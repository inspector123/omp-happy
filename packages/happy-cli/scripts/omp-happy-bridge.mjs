import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

let BunSqliteDatabase = null;
try {
  ({ Database: BunSqliteDatabase } = await import('bun:sqlite'));
} catch {
  // Outside Bun (e.g. unit tests running under Node), MRU lookup falls back to [].
}

const SOCKET_ENV = 'OMP_HAPPY_BRIDGE_SOCKET';
const CONTROL_MODE_ENV = 'OMP_HAPPY_CONTROL_MODE';
const LOCAL_ASK_TOOL = 'ask';
const REMOTE_ASK_TOOL = 'happy_ask';
const PRESENT_MEDIA_TOOL = 'present_media';
// Covers encrypting and uploading a 200 MB file over a slow uplink; a wrapper
// that never answers (older build, crashed) must not hang the agent forever.
const PRESENT_MEDIA_TIMEOUT_MS = 15 * 60_000;
const PROTOCOL_VERSION = 1;
const USAGE_PUBLISH_INTERVAL_MS = 500;
const OMP_MIN_TOKEN_RATE_DURATION_MS = 100;
const ENTRY_POLL_INTERVAL_MS = 2_000;
// Custom messages (e.g. async-result background job deliveries) that the phone
// should mirror. Everything else appended to the session stays local.
const FORWARDED_CUSTOM_TYPES = { 'async-result': true };
// A forked chat replays the copied conversation into its new Happy session.
// These caps keep that replay small: the newest messages only, long text cut.
const HISTORY_MAX_MESSAGES = 300;
const HISTORY_MAX_TEXT_CHARS = 20_000;
const HISTORY_MAX_TOOL_TEXT_CHARS = 2_000;
const HISTORY_MAX_ARGUMENT_DEPTH = 6;

/**
 * Returns the session entries appended since the last poll. `lastEntryCount`
 * is the previous entry count (null before the first poll); a shrunk list
 * means the session manager was reset or switched, so history is skipped and
 * only entries appended after the (re)start are mirrored.
 */
export function selectNewSessionEntries(entries, lastEntryCount) {
  if (!Array.isArray(entries)) {
    return { fresh: [], nextCount: lastEntryCount ?? 0 };
  }
  if (lastEntryCount === null || entries.length < lastEntryCount) {
    return { fresh: [], nextCount: entries.length };
  }
  return { fresh: entries.slice(lastEntryCount), nextCount: entries.length };
}

export function isForwardedCustomEntry(entry) {
  return Boolean(entry)
    && entry.type === 'custom_message'
    && Boolean(FORWARDED_CUSTOM_TYPES[entry.customType]);
}

function clipText(text, maxChars) {
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}\n… [${text.length - maxChars} more characters]`
    : text;
}

function readMessageContent(content) {
  if (typeof content === 'string') return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: '', images: 0 };
  let text = '';
  let images = 0;
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
    if (block?.type === 'image') images += 1;
  }
  return { text, images };
}

function withImageNote(text, images) {
  if (images === 0) return text;
  const note = images === 1 ? '[1 image]' : `[${images} images]`;
  return text.trim() ? `${text}\n\n${note}` : note;
}

function clipArguments(value, depth = 0) {
  if (typeof value === 'string') return clipText(value, HISTORY_MAX_TOOL_TEXT_CHARS);
  if (!value || typeof value !== 'object' || depth >= HISTORY_MAX_ARGUMENT_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => clipArguments(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clipArguments(item, depth + 1)]));
}

/**
 * The current branch of an OMP session as the Happy app shows it: user text,
 * assistant text, tool calls and tool results. Thinking, image data and
 * bookkeeping entries are left out, long text is cut, and only the newest
 * messages are kept, so a forked chat can show its copied history cheaply.
 * `omitted` counts the older messages that were left out.
 */
export function buildBranchHistory(entries, maxMessages = HISTORY_MAX_MESSAGES) {
  const items = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const message = entry?.type === 'message' ? entry.message : undefined;
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'user') {
      const { text, images } = readMessageContent(message.content);
      const shown = withImageNote(text, images);
      if (shown.trim()) items.push({ role: 'user', text: clipText(shown, HISTORY_MAX_TEXT_CHARS) });
    } else if (message.role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : [];
      const text = blocks
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('');
      const toolCalls = blocks
        .filter((block) => block?.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string')
        .map((block) => ({ id: block.id, name: block.name, arguments: clipArguments(block.arguments) }));
      if (text.trim() || toolCalls.length > 0) {
        items.push({ role: 'assistant', text: clipText(text, HISTORY_MAX_TEXT_CHARS), toolCalls });
      }
    } else if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      const { text, images } = readMessageContent(message.content);
      items.push({
        role: 'toolResult',
        toolCallId: message.toolCallId,
        toolName: typeof message.toolName === 'string' ? message.toolName : '',
        text: clipText(withImageNote(text, images), HISTORY_MAX_TOOL_TEXT_CHARS),
        isError: message.isError === true,
      });
    }
  }
  const omitted = Math.max(0, items.length - maxMessages);
  return { items: items.slice(omitted), omitted };
}

function safeStringify(value) {
  const seen = new WeakSet();
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === 'bigint') return item.toString();
    if (typeof item === 'function') return undefined;
    if (item && typeof item === 'object') {
      if (seen.has(item)) return '[Circular]';
      seen.add(item);
    }
    return item;
  });
}

function finiteNonnegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function getMessageUsage(message) {
  if (!message || message.role !== 'assistant' || !message.usage || typeof message.usage !== 'object') {
    return undefined;
  }
  const usage = message.usage;
  return {
    inputTokens: finiteNonnegative(usage.input),
    outputTokens: finiteNonnegative(usage.output),
    cacheCreationInputTokens: finiteNonnegative(usage.cacheWrite),
    cacheReadInputTokens: finiteNonnegative(usage.cacheRead),
  };
}

export function calculateOmpTokensPerSecond(message, isStreaming, now = Date.now()) {
  const usage = getMessageUsage(message);
  if (!usage || usage.outputTokens <= 0) return 0;

  const duration = typeof message.duration === 'number'
    && Number.isFinite(message.duration)
    && message.duration > 0
    ? message.duration
    : isStreaming
      && typeof message.timestamp === 'number'
      && Number.isFinite(message.timestamp)
      ? now - message.timestamp
      : undefined;
  if (duration === undefined || duration < OMP_MIN_TOKEN_RATE_DURATION_MS) return 0;

  const tokensPerSecond = (usage.outputTokens * 1_000) / duration;
  return Number.isFinite(tokensPerSecond) && tokensPerSecond > 0 ? tokensPerSecond : 0;
}

export function createUsageTelemetry() {
  let latestUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  };
  let tokensPerSecond = 0;
  let lastPublishedAt = Number.NEGATIVE_INFINITY;

  const captureUsage = (message) => {
    const usage = getMessageUsage(message);
    if (!usage) return undefined;
    latestUsage = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
    };
    return usage;
  };
  const captureSpeed = (message, isStreaming, now) => {
    const speed = calculateOmpTokensPerSecond(message, isStreaming, now);
    if (speed > 0) tokensPerSecond = speed;
    return speed;
  };
  const resetSpeed = () => {
    tokensPerSecond = 0;
  };

  return {
    startMessage(message, now = Date.now()) {
      const usage = captureUsage(message);
      if (!usage) return false;
      tokensPerSecond = calculateOmpTokensPerSecond(message, true, now);
      return true;
    },
    updateMessage(message, now = Date.now()) {
      const usage = captureUsage(message);
      if (!usage) return false;
      captureSpeed(message, true, now);
      return true;
    },
    endMessage(message, now = Date.now()) {
      const usage = captureUsage(message);
      if (!usage) return false;
      captureSpeed(message, false, now);
      return true;
    },
    resetSpeed,
    reset() {
      latestUsage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      };
      resetSpeed();
      lastPublishedAt = Number.NEGATIVE_INFINITY;
    },
    takeFrame(ctx, { force = false, now = performance.now() } = {}) {
      if (!force && now - lastPublishedAt < USAGE_PUBLISH_INTERVAL_MS) return undefined;
      lastPublishedAt = now;
      const contextUsage = typeof ctx?.getContextUsage === 'function'
        ? ctx.getContextUsage()
        : undefined;
      return {
        type: 'usage',
        ...latestUsage,
        contextTokens: finiteNonnegative(contextUsage?.tokens),
        contextWindow: finiteNonnegative(contextUsage?.contextWindow),
        contextPercent: finiteNonnegative(contextUsage?.percent),
        tokensPerSecond,
      };
    },
  };
}

const DATE_SUFFIX_RE = /-(\d{8})$/;
const LATEST_SUFFIX_RE = /-latest$/;

function extractVersionNumber(id) {
  const dotMatch = id.match(/(?:^|[-_])(\d+\.\d+)/);
  if (dotMatch) return Number.parseFloat(dotMatch[1]);
  const dashMatch = id.match(/(?:^|[-_])(\d{1,2})-(\d{1,2})(?=-|$)/);
  if (dashMatch) return Number.parseFloat(`${dashMatch[1]}.${dashMatch[2]}`);
  const singleMatch = id.match(/(?:^|[-_])(\d+)/);
  if (singleMatch) return Number.parseFloat(singleMatch[1]);
  return 0;
}

function readLocalOmpMruOrder() {
  if (!BunSqliteDatabase) return [];
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.omp', 'agent');
  const dbPath = join(agentDir, 'agent.db');
  if (!existsSync(dbPath)) return [];
  try {
    const db = new BunSqliteDatabase(dbPath, { readonly: true });
    try {
      const rows = db.query('SELECT model_key FROM model_usage ORDER BY last_used_at DESC').all();
      return rows
        .map((row) => (typeof row?.model_key === 'string' ? row.model_key.trim() : ''))
        .filter((key) => key.length > 0);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export function getModelSnapshot(ctx) {
  const modelFacade = ctx?.models;
  if (!modelFacade || typeof modelFacade.list !== 'function') {
    return { models: [], currentModel: undefined };
  }
  const available = modelFacade.list();
  const current = typeof modelFacade.current === 'function' ? modelFacade.current() : undefined;
  const currentModel = current
    && typeof current.id === 'string'
    && typeof current.provider === 'string'
    ? `${current.provider}/${current.id}`
    : undefined;
  const mruOrder = readLocalOmpMruOrder();
  const mruIndex = new Map(mruOrder.map((key, index) => [key, index]));
  const rawModels = Array.isArray(available)
    ? available.flatMap((model) => {
        if (!model || typeof model !== 'object' || typeof model.id !== 'string' || typeof model.provider !== 'string') {
          return [];
        }
        return [{
          provider: model.provider,
          id: model.id,
          code: `${model.provider}/${model.id}`,
          value: typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id,
          ...(typeof model.description === 'string' && model.description.length > 0
            ? { description: model.description }
            : {}),
        }];
      })
    : [];
  rawModels.sort((a, b) => {
    const aCurrent = a.code === currentModel ? 0 : 1;
    const bCurrent = b.code === currentModel ? 0 : 1;
    if (aCurrent !== bCurrent) return aCurrent - bCurrent;

    const aMru = mruIndex.get(a.code) ?? Number.MAX_SAFE_INTEGER;
    const bMru = mruIndex.get(b.code) ?? Number.MAX_SAFE_INTEGER;
    if (aMru !== bMru) return aMru - bMru;

    const providerCmp = a.provider.localeCompare(b.provider);
    if (providerCmp !== 0) return providerCmp;

    const aVer = extractVersionNumber(a.id);
    const bVer = extractVersionNumber(b.id);
    if (aVer !== bVer) return bVer - aVer;

    const aIsLatest = LATEST_SUFFIX_RE.test(a.id);
    const bIsLatest = LATEST_SUFFIX_RE.test(b.id);
    const aDate = a.id.match(DATE_SUFFIX_RE)?.[1] ?? '';
    const bDate = b.id.match(DATE_SUFFIX_RE)?.[1] ?? '';
    const aHasRecency = aIsLatest || aDate !== '';
    const bHasRecency = bIsLatest || bDate !== '';
    if (aHasRecency !== bHasRecency) return aHasRecency ? -1 : 1;
    if (!aHasRecency) return a.id.localeCompare(b.id);
    if (aIsLatest !== bIsLatest) return aIsLatest ? -1 : 1;
    if (aDate && bDate) return bDate.localeCompare(aDate);
    return a.id.localeCompare(b.id);
  });
  const models = rawModels.map(({ code, value, description }) => ({
    code,
    value,
    ...(description ? { description } : {}),
  }));
  return { models, currentModel };
}

export function resolveModel(models, spec) {
  if (!Array.isArray(models)) return undefined;
  const canonicalMatches = models.filter((model) => `${model.provider}/${model.id}` === spec);
  if (canonicalMatches.length === 1) return canonicalMatches[0];
  const shortMatches = models.filter((model) => model.id === spec || model.name === spec);
  return shortMatches.length === 1 ? shortMatches[0] : undefined;
}

export function resolveRequestedModel(modelFacade, spec) {
  const available = typeof modelFacade?.list === 'function' ? modelFacade.list() : [];
  if (typeof modelFacade?.resolve === 'function') {
    return modelFacade.resolve(spec) ?? resolveModel(available, spec);
  }
  return resolveModel(available, spec);
}

const THINKING_LABELS = {
  auto: 'Auto',
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

export function getThinkingSnapshot(pi, ctx) {
  const currentModel = typeof ctx?.models?.current === 'function' ? ctx.models.current() : undefined;
  const efforts = Array.isArray(currentModel?.thinking?.efforts) ? currentModel.thinking.efforts : [];
  const thoughtLevels = efforts.length > 0
    ? ['auto', 'off', ...efforts].flatMap((code) => (
        typeof code === 'string' && THINKING_LABELS[code]
          ? [{ code, value: THINKING_LABELS[code] }]
          : []
      ))
    : [];
  const reportedLevel = typeof pi?.getThinkingLevel === 'function' ? pi.getThinkingLevel() ?? 'off' : 'off';
  const currentThoughtLevel = thoughtLevels.some((level) => level.code === reportedLevel)
    ? reportedLevel
    : thoughtLevels.length > 0 ? 'off' : undefined;
  return { thoughtLevels, currentThoughtLevel };
}

export function formatAskResult(questions, answers) {
  const results = questions.map((question) => {
    const optionLabels = question.options.map((option) => option.label);
    const rawAnswer = answers[question.id] ?? answers[question.question] ?? '';
    const answerValues = Array.isArray(rawAnswer)
      ? rawAnswer.map(String)
      : (rawAnswer
        ? (question.multi === true && !optionLabels.includes(String(rawAnswer))
          ? String(rawAnswer).split(', ').filter(Boolean)
          : [String(rawAnswer)])
        : []);
    const selectedOptions = answerValues.filter((answer) => optionLabels.includes(answer));
    const customAnswers = answerValues.filter((answer) => !optionLabels.includes(answer));
    return {
      id: question.id,
      question: question.question,
      options: optionLabels,
      multi: question.multi === true,
      selectedOptions,
      ...(customAnswers.length > 0 ? { customInput: customAnswers.join(', ') } : {}),
    };
  });
  return {
    content: [{ type: 'text', text: JSON.stringify({ answers }) }],
    details: { results },
  };
}

export function selectAskTools(activeTools, mode) {
  // OMP sessions are controlled by both the terminal and Happy. Keep the
  // app-backed ask tool active regardless of which side sent the prompt.
  const selectedAskTool = REMOTE_ASK_TOOL;
  const askToolNames = new Set([LOCAL_ASK_TOOL, REMOTE_ASK_TOOL]);
  const nextTools = [];
  let insertedAskTool = false;
  for (const toolName of activeTools) {
    if (!askToolNames.has(toolName)) {
      nextTools.push(toolName);
      continue;
    }
    if (!insertedAskTool) {
      nextTools.push(selectedAskTool);
      insertedAskTool = true;
    }
  }
  return nextTools;
}

export async function setOmpSessionTitle(pi, ctx, value) {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title) return undefined;
  if (typeof pi.setSessionName === 'function') {
    await pi.setSessionName(title);
  } else if (typeof ctx?.sessionManager?.setSessionName === 'function') {
    await ctx.sessionManager.setSessionName(title);
  }
  return title;
}

export function resolveMediaPath(cwd, rawPath) {
  const trimmed = rawPath.trim();
  const expanded = trimmed === '~' || trimmed.startsWith('~/')
    ? `${homedir()}${trimmed.slice(1)}`
    : trimmed;
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

export function formatPresentMediaResult(result) {
  const media = Array.isArray(result?.media) ? result.media : [];
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const lines = [];
  if (media.length > 0) {
    lines.push(`Presented ${media.length} file(s) to the user in the Happy app: ${media.map((item) => item.name).join(', ')}`);
  }
  for (const failure of errors) {
    lines.push(`Failed to present ${failure.path}: ${failure.error}`);
  }
  return {
    content: [{ type: 'text', text: lines.join('\n') || 'No files were presented.' }],
    details: { media, errors },
    ...(media.length === 0 ? { isError: true } : {}),
  };
}

// OMP resolves sendUserMessage for an idle prompt only after the whole agent
// run ends. Bridge commands run one at a time, so awaiting it here would hold
// abort, ask answers and model changes until the run they target is over.
export async function sendPromptCommand(pi, command, onError) {
  if (!command || typeof command !== 'object' || command.type !== 'prompt' || typeof command.text !== 'string') {
    return false;
  }
  const options = command.deliverAs === 'followUp' || command.deliverAs === 'steer'
    ? { deliverAs: command.deliverAs }
    : undefined;
  const images = Array.isArray(command.images)
    ? command.images.filter((image) => image
      && typeof image.data === 'string'
      && typeof image.mimeType === 'string')
    : [];
  const content = [
    ...images.map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType })),
    ...(command.text.length > 0 ? [{ type: 'text', text: command.text }] : []),
  ];
  try {
    const delivery = pi.sendUserMessage(content.length === 1 && content[0].type === 'text' ? command.text : content, options);
    Promise.resolve(delivery).catch((error) => onError?.(error));
  } catch (error) {
    onError?.(error);
  }
  return true;
}

export function resolveTuiCommand(command) {
  if (!command || typeof command !== 'object') return undefined;
  if (command.type === 'set_advisor' && typeof command.enabled === 'boolean') {
    return `/advisor ${command.enabled ? 'on' : 'off'}`;
  }
  if (command.type === 'compact_snapcompact') {
    return '/compact snapcompact';
  }
  if (command.type === 'goal_command') {
    if (!['set', 'show', 'pause', 'resume', 'drop'].includes(command.action)) {
      return undefined;
    }
    if (command.action !== 'set') {
      return `/goal ${command.action}`;
    }
    if (typeof command.objective !== 'string') {
      return undefined;
    }
    const objective = command.objective
      .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/[\x00-\x1F\x7F]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return objective ? `/goal set ${objective}` : undefined;
  }
  return undefined;
}

export default function happyBridgeExtension(pi) {
  const socketPath = process.env[SOCKET_ENV];
  if (!socketPath) return;

  let socket;
  let connected = false;
  let buffer = '';
  let latestContext;
  const pendingFrames = [];
  let reconnectTimer;
  let connectedOnce = false;
  let shuttingDown = false;
  let commandQueue = Promise.resolve();
  let pendingTuiCommand;
  let pendingEditorRestore;
  let controlMode = process.env[CONTROL_MODE_ENV] === 'remote' ? 'remote' : 'local';
  const pendingAskRequests = new Map();
  const pendingPresentRequests = new Map();
  const usageTelemetry = createUsageTelemetry();

  // Custom messages (e.g. async-result background job deliveries) are appended
  // straight to the session without flowing through the agent event stream, so
  // the only extension-visible signal is the session entry list itself. Poll it
  // and forward new entries the phone should mirror.
  let entryPollTimer;
  let lastEntryCount = null;

  const send = (frame) => {
    let line;
    try {
      line = `${safeStringify(frame)}\n`;
    } catch {
      return;
    }
    if (connected && socket?.writable) socket.write(line);
    else pendingFrames.push(line);
  };
  const publishUsage = (ctx, options) => {
    if (!ctx) return false;
    const frame = usageTelemetry.takeFrame(ctx, options);
    if (!frame) return false;
    send(frame);
    return true;
  };
  const resetLiveSpeed = () => {
    usageTelemetry.resetSpeed();
  };

  const pollSessionEntries = () => {
    const sessionManager = latestContext?.sessionManager;
    if (!sessionManager || typeof sessionManager.getEntries !== 'function') return;
    let entries;
    try {
      entries = sessionManager.getEntries();
    } catch {
      return;
    }
    const { fresh, nextCount } = selectNewSessionEntries(entries, lastEntryCount);
    lastEntryCount = nextCount;
    for (const entry of fresh) {
      if (!isForwardedCustomEntry(entry)) continue;
      send({
        type: 'agent_event',
        event: {
          type: 'custom_message',
          customType: entry.customType,
          content: entry.content,
          details: entry.details,
        },
      });
    }
  };

  const ensureEntryPolling = (ctx) => {
    latestContext = ctx;
    lastEntryCount = null;
    if (entryPollTimer) return;
    if (typeof ctx?.setInterval === 'function') {
      entryPollTimer = ctx.setInterval(() => {
        try {
          pollSessionEntries();
        } catch {
          // Polling must never break the host session; the next tick retries.
        }
      }, ENTRY_POLL_INTERVAL_MS);
      return;
    }
    // Older OMP builds without ctx.setInterval: fall back to a raw unref'd
    // timer so the poll cannot keep the process alive.
    entryPollTimer = setInterval(() => {
      try {
        pollSessionEntries();
      } catch {
        // Polling must never break the host session; the next tick retries.
      }
    }, ENTRY_POLL_INTERVAL_MS);
    entryPollTimer.unref?.();
  };

  const setControlMode = (mode) => {
    if (mode !== 'local' && mode !== 'remote') return false;
    controlMode = mode;
    if (typeof pi.getActiveTools === 'function' && typeof pi.setActiveTools === 'function') {
      const activeTools = pi.getActiveTools();
      const nextTools = selectAskTools(activeTools, controlMode);
      if (nextTools.length !== activeTools.length || nextTools.some((name, index) => name !== activeTools[index])) {
        pi.setActiveTools(nextTools);
      }
    }
    return true;
  };
  if (typeof pi.registerTool === 'function') {
    const z = pi.zod;
    pi.registerTool({
      name: REMOTE_ASK_TOOL,
      label: 'Ask',
      description: 'Ask the user one or more questions during execution.',
      parameters: z.object({
        questions: z.array(z.object({
          id: z.string(),
          question: z.string(),
          header: z.string().optional(),
          options: z.array(z.object({
            label: z.string(),
            description: z.string().optional(),
            preview: z.string().optional(),
          })),
          multi: z.boolean().optional(),
          recommended: z.number().optional(),
        })).min(1),
      }),
      async execute(toolCallId, params, signal) {
        const answers = await new Promise((resolve, reject) => {
          const abort = () => {
            pendingAskRequests.delete(toolCallId);
            reject(new Error('Ask request aborted'));
          };
          signal?.addEventListener('abort', abort, { once: true });
          pendingAskRequests.set(toolCallId, {
            resolve: (value) => {
              signal?.removeEventListener('abort', abort);
              resolve(value);
            },
          });
          send({ type: 'ask_request', id: toolCallId, questions: params.questions });
        });
        return formatAskResult(params.questions, answers);
      },
    });
    pi.registerTool({
      name: 'change_title',
      label: 'Change title',
      description: 'Change the title of the current Happy chat session.',
      parameters: z.object({
        title: z.string().min(1),
      }),
      async execute(_toolCallId, params) {
        const title = await setOmpSessionTitle(pi, latestContext, params.title);
        if (!title) {
          return {
            content: [{ type: 'text', text: 'Title must not be empty.' }],
            isError: true,
          };
        }
        send({ type: 'change_title', title });
        return {
          content: [{ type: 'text', text: `Changed Happy session title to "${title}".` }],
          details: { title, ompSessionName: typeof pi.getSessionName === 'function' ? pi.getSessionName() : title },
        };
      },
    });
    pi.registerTool({
      name: PRESENT_MEDIA_TOOL,
      label: 'Present media',
      description: [
        'Show or send files to the user in the Happy app, where they can view, play, and download them.',
        'Use this whenever the user should see a screenshot, chart, photo, generated image, or video, hear an audio file, or receive any file; reading a file does not display it to the user.',
        'Images (.png .jpg .jpeg .gif .webp .bmp) and videos (.mp4 .m4v .mov .webm) show inline; audio (.mp3 .m4a .aac .wav .ogg .opus .flac) gets a play button; any other file shows as a download card. Up to 200 MB each. If a video is larger, re-encode a smaller copy first (for example ffmpeg -i in.mp4 -vf scale=-2:720 -c:v libx264 -crf 28 -preset fast -c:a aac -b:a 96k out.mp4) and present that.',
      ].join(' '),
      parameters: z.object({
        paths: z.array(z.string().min(1)).min(1).max(10)
          .describe('File paths, absolute or relative to the working directory.'),
      }),
      async execute(toolCallId, params, signal) {
        const cwd = latestContext?.cwd ?? process.cwd();
        const paths = params.paths.map((path) => resolveMediaPath(cwd, path));
        if (signal?.aborted) throw new Error('Present media request aborted');
        const result = await new Promise((resolve, reject) => {
          const finish = (callback) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            pendingPresentRequests.delete(toolCallId);
            callback();
          };
          const abort = () => finish(() => reject(new Error('Present media request aborted')));
          const timer = setTimeout(
            () => finish(() => reject(new Error('Happy did not confirm the upload within 5 minutes'))),
            PRESENT_MEDIA_TIMEOUT_MS,
          );
          signal?.addEventListener('abort', abort, { once: true });
          pendingPresentRequests.set(toolCallId, (value) => finish(() => resolve(value)));
          send({ type: 'present_media', id: toolCallId, paths });
        });
        return formatPresentMediaResult(result);
      },
    });
  }



  const publishReady = (ctx) => {
    latestContext = ctx;
    const modelSnapshot = getModelSnapshot(ctx);
    const thinkingSnapshot = getThinkingSnapshot(pi, ctx);
    send({
      type: 'ready',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      cwd: ctx.cwd,
      models: modelSnapshot.models,
      currentModel: modelSnapshot.currentModel,
      thoughtLevels: thinkingSnapshot.thoughtLevels,
      currentThoughtLevel: thinkingSnapshot.currentThoughtLevel,
      title: typeof pi.getSessionName === 'function'
        ? pi.getSessionName()
        : ctx.sessionManager.getSessionName?.(),
    });
    publishUsage(ctx, { force: true });
  };

  const handleCommand = async (command) => {
    if (!command || typeof command !== 'object') return;
    const reportPromptError = (error) => {
      send({ type: 'bridge_error', message: error instanceof Error ? error.message : String(error) });
    };
    if (await sendPromptCommand(pi, command, reportPromptError)) {
      return;
    }
    if (command.type === 'set_control_mode') {
      if (!setControlMode(command.mode)) {
        send({ type: 'bridge_error', message: `Invalid OMP control mode: ${String(command.mode)}` });
      }
      return;
    }
    const tuiCommand = resolveTuiCommand(command);
    if (tuiCommand) {
      if (!latestContext?.ui) {
        send({ type: 'bridge_error', message: 'OMP command control requires an interactive session' });
        return;
      }
      pendingTuiCommand = tuiCommand;
      pendingEditorRestore = latestContext.ui.getEditorText();
      latestContext.ui.setEditorText(tuiCommand);
      send({ type: 'tui_command_ready', command: tuiCommand });
      return;
    }
    if (command.type === 'set_title') {
      const title = await setOmpSessionTitle(pi, latestContext, command.title);
      if (!title) {
        send({ type: 'bridge_error', message: 'OMP session title must not be empty' });
      } else {
        send({ type: 'change_title', title });
      }
      return;
    }
    if (command.type === 'abort') {
      await latestContext?.abort();
      send({ type: 'aborted' });
      return;
    }
    if (command.type === 'set_model' && typeof command.spec === 'string' && latestContext) {
      const model = resolveRequestedModel(latestContext.models, command.spec);
      if (!model || !(await pi.setModel(model))) {
        send({ type: 'bridge_error', message: `Unable to select OMP model: ${command.spec}` });
      } else {
        publishReady(latestContext);
      }
    }
    if (command.type === 'set_thinking_level' && typeof command.level === 'string' && latestContext) {
      const snapshot = getThinkingSnapshot(pi, latestContext);
      if (!snapshot.thoughtLevels.some((level) => level.code === command.level)) {
        send({ type: 'bridge_error', message: `Unable to select OMP thinking level: ${command.level}` });
      } else {
        pi.setThinkingLevel(command.level);
        publishReady(latestContext);
      }
    }
    if (command.type === 'ask_response' && typeof command.id === 'string') {
      const pending = pendingAskRequests.get(command.id);
      if (!pending) {
        send({ type: 'bridge_error', message: `No pending OMP ask request: ${command.id}` });
        return;
      }
      pendingAskRequests.delete(command.id);
      pending.resolve(command.answers && typeof command.answers === 'object' ? command.answers : {});
    }
    if (command.type === 'present_media_result' && typeof command.id === 'string') {
      const resolvePresent = pendingPresentRequests.get(command.id);
      if (!resolvePresent) {
        send({ type: 'bridge_error', message: `No pending present_media request: ${command.id}` });
        return;
      }
      resolvePresent(command);
    }
    if (command.type === 'get_history' && typeof command.id === 'string') {
      const sessionManager = latestContext?.sessionManager;
      const branch = typeof sessionManager?.getBranch === 'function' ? sessionManager.getBranch() : [];
      send({ type: 'history', id: command.id, ...buildBranchHistory(branch) });
    }
  };

  const connect = () => {
    if (shuttingDown) return;
    socket = createConnection(socketPath);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      connected = true;
      buffer = '';
      for (const frame of pendingFrames.splice(0)) socket.write(frame);
      if (connectedOnce && latestContext) publishReady(latestContext);
      connectedOnce = true;
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const command = JSON.parse(line);
          commandQueue = commandQueue
            .then(() => handleCommand(command))
            .catch((error) => {
              send({ type: 'bridge_error', message: error instanceof Error ? error.message : String(error) });
            });
        } catch {
          send({ type: 'bridge_error', message: 'Invalid bridge command JSON' });
        }
      }
    });
    socket.on('close', () => {
      connected = false;
      if (!shuttingDown && !reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          connect();
        }, 250);
      }
    });
    socket.on('error', () => {
      connected = false;
      socket?.destroy();
    });
  };

  connect();

  pi.events.on('task:subagent:lifecycle', (payload) => {
    send({ type: 'subagent_lifecycle', payload });
  });

  pi.on('session_start', async (_event, ctx) => {
    usageTelemetry.reset();
    setControlMode(controlMode);
    ensureEntryPolling(ctx);
    publishReady(ctx);
  });
  pi.on('session_switch', async (event, ctx) => {
    usageTelemetry.reset();
    ensureEntryPolling(ctx);
    publishReady(ctx);
    send({ type: 'agent_event', event });
  });
  pi.on('input', async (event, ctx) => {
    if (pendingTuiCommand === event.text.trim() && pendingEditorRestore !== undefined) {
      const editorText = pendingEditorRestore;
      pendingTuiCommand = undefined;
      pendingEditorRestore = undefined;
      queueMicrotask(() => ctx.ui.setEditorText(editorText));
    }
    // Inputs from either controller must preserve the app-backed ask tool.
    latestContext = ctx;
    send({ type: 'input', text: event.text, source: event.source, images: event.images });
  });

  for (const eventName of [
    'agent_start',
    'agent_end',
    'turn_start',
    'turn_end',
    'message_start',
    'message_update',
    'message_end',
    'tool_execution_start',
    'tool_execution_update',
    'tool_execution_end',
    'tool_approval_requested',
    'tool_approval_resolved',
    'session.compacting',
    'session_compact',
    'session_branch',
    'session_tree',
    'goal_updated',
  ]) {
    pi.on(eventName, async (event, ctx) => {
      latestContext = ctx;
      const now = performance.now();
      const wallNow = Date.now();
      let forceUsage = false;
      switch (eventName) {
        case 'agent_start':
        case 'turn_start':
        case 'turn_end':
          forceUsage = true;
          break;
        case 'message_start':
          if (usageTelemetry.startMessage(event.message, wallNow)) forceUsage = true;
          break;
        case 'message_update':
          usageTelemetry.updateMessage(event.message, wallNow);
          break;
        case 'message_end':
          usageTelemetry.endMessage(event.message, wallNow);
          forceUsage = true;
          break;
        case 'agent_end':
          forceUsage = true;
          break;
        case 'session.compacting':
        case 'session_compact':
        case 'session_branch':
        case 'session_tree':
          resetLiveSpeed();
          forceUsage = true;
          break;
      }
      send({ type: 'agent_event', event });
      if (eventName === 'message_update') {
        publishUsage(ctx, { now });
      } else if (forceUsage) {
        publishUsage(ctx, { force: true, now });
      }
    });
  }

  pi.on('session_shutdown', async (event, ctx) => {
    latestContext = ctx;
    resetLiveSpeed();
    send({ type: 'agent_event', event });
    publishUsage(ctx, { force: true });
    shuttingDown = true;
    clearTimeout(reconnectTimer);
    socket?.end();
  });
}
