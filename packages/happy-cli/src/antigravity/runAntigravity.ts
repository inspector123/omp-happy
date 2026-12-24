/**
 * Mirrors one Antigravity conversation into a Happy chat by driving the
 * antigravity.google.com web UI in a background browser tab (see AntigravityWeb).
 *
 * - Messages typed in the Happy app are typed into the web page and sent.
 * - What the page shows (user messages, the agent's text, task notices) is read
 *   every second and posted to the Happy chat once it is final.
 * - The stop button in the app presses the page's cancel button.
 * - The Happy chat is tied to the conversation through a stable session tag, so
 *   a restart of this process continues the same chat instead of opening a new one.
 *
 * Nothing here talks to Antigravity directly; the browser page is the only interface.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEnvelope } from '@slopus/happy-wire';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { configuration } from '@/configuration';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { initialMachineMetadata } from '@/daemon/run';
import { encodeBase64 } from '@/api/encryption';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { Credentials, readSettings } from '@/persistence';
import { logger } from '@/ui/logger';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { connectionState } from '@/utils/serverConnectionErrors';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { delay } from '@/utils/time';
import { AntigravityWeb, looseText, SendNotConfirmedError, type WebSnapshot, type WebState } from './antigravityWeb';

export type RunAntigravityOptions = {
  credentials: Credentials;
  /** Conversation title (or cascade id) in the Antigravity web UI. */
  conversation: string;
  /** Instance name to search first, for example `amd-hollow-orbit`. */
  preferredInstance?: string;
  /** File holding the browser's CDP port. */
  cdpPortFile: string;
  /** Shell command that starts the browser when its CDP port does not answer. */
  ensureBrowserCommand?: string;
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
};

type BridgeState = WebState & {
  /** Happy chat the records below belong to; a different chat gets the whole conversation once. */
  happySessionId?: string;
  /** Layout of the records below; older layouts are replaced by a baseline of what the page shows. */
  recordVersion?: number;
  /** User messages and agent text segments already in the Happy chat (see itemKey). */
  posted?: string[];
  /** Step rows (data-step-index) already posted as tool calls, and those posted as finished. */
  stepsCalled?: string[];
  stepsDone?: string[];
};

const RECORD_VERSION = 2;

const POLL_MS = 1_000;
const MAX_REMEMBERED_ITEMS = 5_000;
const DOWN_NOTICE_AFTER_MS = 30_000;
const REPAIR_INTERVAL_MS = 5 * 60_000;
const CONNECTION_LOST_RELOAD_MS = 20_000;
const QUEUED_IDLE_SEND_MS = 10_000;
const AWAIT_REPLY_LIMIT_MS = 15 * 60_000;

/** Short hash of a text with whitespace collapsed. */
function textKey(text: string): string {
  return createHash('sha1').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
}

export async function runAntigravity(opts: RunAntigravityOptions): Promise<void> {
  const slug = opts.conversation.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'conversation';
  const stateDir = join(configuration.happyHomeDir, 'antigravity');
  const statePath = join(stateDir, `${slug}.json`);
  mkdirSync(stateDir, { recursive: true });
  const log = (message: string) => {
    logger.debug(`[antigravity] ${message}`);
    console.log(`[antigravity] ${new Date().toISOString()} ${message}`);
  };

  let state: BridgeState = {};
  try {
    state = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    // First run for this conversation.
  }
  // Records from an older layout, or none at all for an existing chat, start from a
  // baseline: what the page shows on the first read is marked as posted, not posted again.
  let baseline = state.recordVersion !== RECORD_VERSION;
  const posted = new Set(baseline ? [] : state.posted ?? []);
  const stepsCalled = new Set(state.stepsCalled ?? []);
  const stepsDone = new Set(state.stepsDone ?? []);
  /** Steps posted as tool calls in this run that have no result yet. */
  const openSteps = new Set<string>();
  let stateDirty = false;
  const saveState = () => {
    state.recordVersion = RECORD_VERSION;
    state.posted = [...posted].slice(-MAX_REMEMBERED_ITEMS);
    state.stepsCalled = [...stepsCalled].slice(-MAX_REMEMBERED_ITEMS);
    state.stepsDone = [...stepsDone].slice(-MAX_REMEMBERED_ITEMS);

    writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(`${statePath}.tmp`, statePath);
    stateDirty = false;
  };

  connectionState.setBackend('antigravity');
  const api = await ApiClient.create(opts.credentials);
  const settings = await readSettings();
  if (!settings?.machineId) {
    throw new Error('No machine ID found in settings');
  }
  await api.getOrCreateMachine({ machineId: settings.machineId, metadata: initialMachineMetadata });

  // The app shows this flavor as Antigravity with Gemini's icon; agent messages still use
  // the `gemini` provider tag, which the app's message schema accepts.
  const { state: agentState, metadata } = createSessionMetadata({
    flavor: 'antigravity',
    machineId: settings.machineId,
    startedBy: opts.startedBy,
  });
  // With the account's shared secret (legacy credentials) the server hands the same
  // session back for the same tag, so restarts continue one chat. Data-key accounts
  // cannot decrypt an existing session's key here, so they get a new chat per run.
  const sessionTag = opts.credentials.encryption.type === 'legacy' ? `antigravity-web-${slug}` : randomUUID();
  const response = await api.getOrCreateSession({ tag: sessionTag, metadata, state: agentState });
  // A chat this state file has not filled yet gets the conversation's history on the first read.
  if (response && state.happySessionId !== response.id) {
    posted.clear();
    stepsCalled.clear();
    stepsDone.clear();
    baseline = false;
    state.happySessionId = response.id;
    stateDirty = true;
  }
  log(`Happy session ${response?.id ?? '(offline)'}`);

  let session: ApiSessionClient;
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state: agentState,
    response,
    onSessionSwap: (next) => {
      next.skipExistingMessages();
      session = next;
    },
  });
  session = initialSession;
  // The chat is reused across restarts. Messages already in it were handled by an
  // earlier run; typing them into Antigravity again would repeat old requests.
  session.skipExistingMessages();
  // A reused chat may carry an archived state from an earlier run.
  session.updateMetadata((current) => ({ ...current, ...metadata, summary: current.summary }));

  if (response) {
    try {
      await notifyDaemonSessionStarted(response.id, metadata, {
        encryptionKey: encodeBase64(response.encryptionKey),
        encryptionVariant: response.encryptionVariant,
        seq: response.seq,
        metadataVersion: response.metadataVersion,
        agentStateVersion: response.agentStateVersion,
      });
    } catch (error) {
      logger.debug('[antigravity] Failed to report session to daemon:', error);
    }
  }

  const web = new AntigravityWeb({
    cdpPortFile: opts.cdpPortFile,
    ensureBrowserCommand: opts.ensureBrowserCommand,
    preferredInstance: opts.preferredInstance,
    conversation: opts.conversation,
    state,
    onStateChange: () => {
      stateDirty = true;
    },
    log,
  });

  const notice = (text: string) => session.sendSessionProtocolMessage(createEnvelope('agent', { t: 'service', text }));

  let stopping = false;
  let archive = false;
  let wake = Promise.withResolvers<void>();
  const wakeNow = () => wake.resolve();
  const outbox: string[] = [];
  /** Texts typed from the app that the page has not shown back yet. */
  const pendingEcho: string[] = [];
  let sendFailures = 0;

  /** True from the moment the app sends a message until Antigravity has answered it. */
  let awaitingReply = false;
  let awaitingSince = 0;
  let answeredPolls = 0;

  session.onUserMessage((message) => {
    const text = message.content.text?.trim();
    if (!text) return;
    outbox.push(text);
    awaitingReply = true;
    awaitingSince = Date.now();
    answeredPolls = 0;
    // Show the processing state right away, as for any other agent.
    setBusy(true);
    wakeNow();
  });
  session.rpcHandlerManager.registerHandler('abort', async () => {
    try {
      const cancelled = await web.cancel();
      awaitingReply = false;
      log(cancelled ? 'Pressed cancel on the page' : 'Abort requested but the page shows no running turn');
    } catch (error) {
      log(`Abort failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  registerKillSessionHandler(session.rpcHandlerManager, async () => {
    archive = true;
    stopping = true;
    wakeNow();
  });
  const onSignal = () => {
    stopping = true;
    wakeNow();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  let busy = false;
  /** The app's processing indicator: the keep-alive "thinking" flag plus turn start and end events. */
  function setBusy(next: boolean): void {
    if (next === busy) return;
    busy = next;
    session.keepAlive(busy, 'remote');
    if (busy) {
      session.sendAgentMessage('gemini', { type: 'task_started', id: randomUUID() });
    } else {
      // A step the page never showed as finished (cancelled turn) stops spinning in the app.
      for (const id of openSteps) {
        stepsDone.add(id);
        stateDirty = true;
        session.sendAgentMessage('gemini', { type: 'tool-result', callId: `agy-step-${id}`, output: 'stopped', id: randomUUID() });
      }
      openSteps.clear();
      session.sendAgentMessage('gemini', { type: 'task_complete', id: randomUUID() });
      session.sendSessionEvent({ type: 'ready' });
    }
  }
  session.keepAlive(busy, 'remote');
  const keepAliveInterval = setInterval(() => session.keepAlive(busy, 'remote'), 2_000);

  let lastTitle = '';
  let previousAgentTexts = new Map<string, string>();
  let healthy = false;
  let failures = 0;
  let lastHealthyAt = Date.now();
  let downNoticeSent = false;
  let lastReloadAt = 0;
  let lastResetAt = 0;
  /** When one of our messages started waiting in the page's queue while the agent was idle. */
  let queuedIdleSince: number | null = null;
  /** When the page started showing "Lost connection to the remote instance". */
  let connectionLostSince: number | null = null;

  /** Posts what the page shows that the chat does not have yet. */
  /**
   * Posts what the page shows that the chat does not have yet. Every entry is identified
   * by the page's own step index (data-step-index): agent text segments and tool steps
   * carry one, and a user message is identified by the step index before it plus its text.
   * The page drops and reloads older turns as it re-renders, so identities never depend on
   * how much history is loaded; a user message whose predecessor is not loaded is skipped.
   */
  const mirror = (snap: WebSnapshot) => {
    const agentTexts = new Map<string, string>();
    const allLoaded = !snap.olderLabel || snap.olderLabel.startsWith('No more');
    let previousId: string | null = allLoaded ? 'start' : null;
    const lastIndex = snap.items.length - 1;
    for (let i = 0; i <= lastIndex; i++) {
      const item = snap.items[i];
      if (item.kind === 'progress') continue;
      if (item.kind === 'step') {
        previousId = `step:${item.id}`;
        // The page's "Thinking for 148s" row is a timer, not a tool step.
        if (/^thinking/i.test(item.verb)) continue;
        // "Running …" turns into "Ran …" when the step ends; other verbs ending in -ing are in progress too.
        const finished = !/ing$/i.test(item.verb);
        const callId = `agy-step-${item.id}`;
        if (baseline) {
          stepsCalled.add(item.id);
          if (finished) stepsDone.add(item.id);
          stateDirty = true;
          continue;
        }
        if (!stepsCalled.has(item.id)) {
          stepsCalled.add(item.id);
          openSteps.add(item.id);
          stateDirty = true;
          session.sendAgentMessage('gemini', {
            type: 'tool-call', name: 'AntigravityStep', callId, input: { verb: item.verb, title: item.text }, id: randomUUID(),
          });
        }
        if (finished && !stepsDone.has(item.id)) {
          stepsDone.add(item.id);
          openSteps.delete(item.id);
          stateDirty = true;
          session.sendAgentMessage('gemini', {
            type: 'tool-result', callId, output: `${item.verb} ${item.text}`, id: randomUUID(),
            isError: /Exited with code [1-9]/.test(item.text),
          });
        }
        continue;
      }
      if (item.kind === 'user') {
        const key = previousId === null ? null : `user:${previousId}:${textKey(item.text)}`;
        previousId = key;
        if (key === null || posted.has(key)) continue;
        posted.add(key);
        stateDirty = true;
        if (baseline) continue;
        const echo = pendingEcho.findIndex((sent) => looseText(sent) === looseText(item.text));
        if (echo >= 0) {
          pendingEcho.splice(echo, 1);
          continue;
        }
        session.sendSessionProtocolMessage(createEnvelope('user', { t: 'text', text: item.text }));
        continue;
      }
      const key = item.id ? `seg:${item.id}` : `seg:${previousId ?? 'unknown'}:${textKey(item.text)}`;
      previousId = key;
      agentTexts.set(key, item.text);
      // The newest segment of a running turn is still being written.
      if (snap.running && i === lastIndex) continue;
      // While the turn runs, wait until a finished segment reads the same twice.
      if (snap.running && previousAgentTexts.get(key) !== item.text) continue;
      if (posted.has(key)) continue;
      posted.add(key);
      stateDirty = true;
      if (baseline) continue;
      if (item.kind === 'system') {
        notice(item.text);
      } else {
        session.sendAgentMessage('gemini', { type: 'message', message: item.text });
      }
    }
    previousAgentTexts = agentTexts;
    baseline = false;
  };

  const tick = async () => {
    if (!healthy) {
      await web.ensureReady();
      healthy = true;
      failures = 0;
      log(`Ready: ${web.conversationLabel}`);
      if (downNoticeSent) {
        notice(`Reconnected to ${web.conversationLabel}.`);
        downNoticeSent = false;
      }
    }
    const snap = await web.snapshot();
    const selected = snap.rows.find((row) => row.selected);
    if (!selected || selected.id !== state.cascadeId || !snap.hasInput) {
      throw new Error('The conversation is no longer open on the page');
    }
    lastHealthyAt = Date.now();

    // The page asks for a refresh when its link to the instance drops; do that once it
    // has lasted a while, at most once a minute.
    if (!snap.connectionLost) {
      connectionLostSince = null;
    } else if (connectionLostSince === null) {
      connectionLostSince = Date.now();
    } else if (Date.now() - connectionLostSince > CONNECTION_LOST_RELOAD_MS && Date.now() - lastReloadAt > 60_000) {
      log('The page lost its connection to the instance; reloading it');
      connectionLostSince = null;
      lastReloadAt = Date.now();
      healthy = false;
      await web.reloadPage();
      return;
    }

    if (selected.title && selected.title !== lastTitle) {
      lastTitle = selected.title;
      session.updateMetadata((current) => ({
        ...current,
        summary: { text: `Antigravity: ${selected.title}`, updatedAt: Date.now() },
      }));
    }

    // Post what the page shows first, so a turn's user message precedes its start event
    // and its last segment precedes its completion.
    mirror(snap);
    // The app's message counts as answered once the page shows it (its echo was matched),
    // the agent is idle and the newest entry is no longer a user message, two polls in a row.
    const lastContent = [...snap.items].reverse().find((item) => item.kind !== 'progress');
    const answered = !snap.running && outbox.length === 0 && pendingEcho.length === 0
      && lastContent !== undefined && lastContent.kind !== 'user';
    answeredPolls = answered ? answeredPolls + 1 : 0;
    if (awaitingReply && (answeredPolls >= 2 || (!snap.running && Date.now() - awaitingSince > AWAIT_REPLY_LIMIT_MS))) {
      awaitingReply = false;
    }
    setBusy(snap.running || awaitingReply || outbox.length > 0);

    // After a cancel the page keeps queued messages until someone presses "Send now".
    // A message from the app that waits while the agent is idle gets that press.
    const ownQueued = snap.queued.find((queued) => pendingEcho.some((sent) => looseText(sent) === looseText(queued)));
    if (snap.running || !ownQueued) {
      queuedIdleSince = null;
    } else if (queuedIdleSince === null) {
      queuedIdleSince = Date.now();
    } else if (Date.now() - queuedIdleSince > QUEUED_IDLE_SEND_MS) {
      queuedIdleSince = null;
      if (await web.sendQueuedNow(ownQueued)) log('Pressed Send now on a queued message');
    }

    if (!snap.running && outbox.length > 0) {
      const text = outbox.splice(0).join('\n\n');
      pendingEcho.push(text);
      try {
        await web.send(text);
        sendFailures = 0;
        log(`Sent ${text.length} characters`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (error instanceof SendNotConfirmedError) {
          // It may have arrived; keep listening for its echo and do not type it again.
          sendFailures = 0;
          log(`Send not confirmed: ${reason}`);
          throw error;
        }
        pendingEcho.splice(pendingEcho.indexOf(text), 1);
        sendFailures++;
        // A page that keeps refusing may belong to an instance that went away.
        if (sendFailures >= 2) web.forgetInstance();
        if (sendFailures >= 3) {
          sendFailures = 0;
          awaitingReply = false;
          notice(`Could not send this message to Antigravity: ${reason}`);
        } else {
          outbox.unshift(text);
        }
        throw error;
      }
    }
  };

  try {
    while (!stopping) {
      try {
        await tick();
      } catch (error) {
        healthy = false;
        failures++;
        const reason = error instanceof Error ? error.message : String(error);
        log(`Not ready (attempt ${failures}): ${reason}`);
        if (!downNoticeSent && Date.now() - lastHealthyAt > DOWN_NOTICE_AFTER_MS) {
          notice(`Lost the Antigravity page (${reason}). Reconnecting; messages sent now are delivered when it is back.`);
          downNoticeSent = true;
        }
        // Keep repairs to a person's pace: a reload or a fresh browser connection
        // at most every few minutes, and waits that grow to a minute between tries.
        if (failures >= 3 && Date.now() - lastReloadAt > REPAIR_INTERVAL_MS) {
          lastReloadAt = Date.now();
          await web.reloadPage();
        }
        if (failures >= 6 && Date.now() - lastResetAt > REPAIR_INTERVAL_MS) {
          lastResetAt = Date.now();
          web.dispose();
        }
        if (stateDirty) saveState();
        await delay(Math.min(60_000, 2_000 * 2 ** Math.min(failures, 5)));
        continue;
      }
      if (stateDirty) saveState();
      await Promise.race([wake.promise, delay(POLL_MS)]);
      wake = Promise.withResolvers<void>();
    }
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    clearInterval(keepAliveInterval);
    reconnectionHandle?.cancel();
    if (stateDirty) saveState();
    web.dispose();
    try {
      if (archive) {
        session.updateMetadata((current) => ({
          ...current,
          lifecycleState: 'archived',
          lifecycleStateSince: Date.now(),
          archivedBy: 'cli',
          archiveReason: 'Session ended',
        }));
      }
      session.sendSessionDeath();
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug('[antigravity] Session close failed:', error);
    }
  }
}
