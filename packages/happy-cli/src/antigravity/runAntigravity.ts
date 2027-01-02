/**
 * Runs one Antigravity conversation as a Happy chat. `AgyChat` talks to the Antigravity
 * CLI; this file connects it to the phone.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { createEnvelope } from '@slopus/happy-wire';
import { z } from 'zod';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { decodeBase64, encodeBase64 } from '@/api/encryption';
import type { Session } from '@/api/types';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { configuration } from '@/configuration';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { initialMachineMetadata } from '@/daemon/run';
import { Credentials, readSettings } from '@/persistence';
import { logger } from '@/ui/logger';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { connectionState } from '@/utils/serverConnectionErrors';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { AgyChat, type Position } from './agyChat';
import { agyBinary, agyDataDir, findConversation, listModels, openElsewhere } from './agyCli';

export type RunAntigravityOptions = {
  credentials: Credentials;
  /** Id or title of a saved conversation to continue; without it a new one starts. */
  conversation?: string;
  model?: string;
  startedBy?: 'daemon' | 'terminal';
};

const KEEP_ALIVE_MS = 2_000;
const TITLE_CHARS = 60;

const savedSchema = z.object({
  happySessionId: z.string(),
  position: z.object({ conversationId: z.string(), offset: z.number(), step: z.number() }),
});

export async function runAntigravity(opts: RunAntigravityOptions): Promise<void> {
  const log = (message: string) => {
    logger.debug(`[antigravity] ${message}`);
    console.log(`[antigravity] ${message}`);
  };
  const stateDir = join(configuration.happyHomeDir, 'antigravity');
  const attachmentsDir = join(stateDir, 'attachments');
  mkdirSync(attachmentsDir, { recursive: true });

  const conversation = opts.conversation ? await findConversation(opts.conversation) : null;
  if (opts.conversation && !conversation) throw new Error(`No Antigravity conversation matches "${opts.conversation}"`);

  connectionState.setBackend('antigravity');
  const api = await ApiClient.create(opts.credentials);
  const settings = await readSettings();
  if (!settings?.machineId) throw new Error('No machine ID found in settings');
  await api.getOrCreateMachine({ machineId: settings.machineId, metadata: initialMachineMetadata });

  const { state: agentState, metadata } = createSessionMetadata({
    flavor: 'antigravity',
    machineId: settings.machineId,
    startedBy: opts.startedBy,
  });
  if (conversation) metadata.agyConversationId = conversation.id;

  // The server returns the same chat for the same tag, so `--conversation` continues one
  // chat across restarts. Accounts without a shared secret cannot reopen a chat this way.
  const continuesChat = opts.conversation !== undefined && opts.credentials.encryption.type === 'legacy';
  const sessionTag = continuesChat ? `antigravity-web-${slug(opts.conversation!)}` : randomUUID();
  const reopened = opts.startedBy === 'daemon' ? reopenedSession(metadata, agentState) : null;
  const response = reopened ?? await api.getOrCreateSession({ tag: sessionTag, metadata, state: agentState });
  log(`Happy chat ${response?.id ?? '(offline)'}`);

  let session: ApiSessionClient;
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state: agentState,
    response,
    onSessionSwap: (next) => {
      if (continuesChat) next.skipExistingMessages();
      session = next;
    },
  });
  session = initialSession;
  if (reopened || continuesChat) {
    // An earlier run already handled the messages in this chat.
    session.skipExistingMessages();
    session.updateMetadata((current) => ({ ...current, ...metadata, summary: current.summary ?? titleFor(conversation?.title) }));
  }
  if (response) {
    await notifyDaemonSessionStarted(response.id, metadata, {
      encryptionKey: encodeBase64(response.encryptionKey),
      encryptionVariant: response.encryptionVariant,
      seq: response.seq,
      metadataVersion: response.metadataVersion,
      agentStateVersion: response.agentStateVersion,
    }).catch((error) => logger.debug('[antigravity] Failed to report session to daemon:', error));
  }

  let busy = false;
  let knownConversationId = conversation?.id;
  const chat = new AgyChat({
    binary: agyBinary(),
    cwd: process.cwd(),
    dataDir: agyDataDir(),
    conversationId: conversation?.id,
    position: conversation && response ? savedPosition(stateDir, conversation.id, response.id) : undefined,
    openElsewhere,
    events: {
      position: (position) => {
        if (knownConversationId !== position.conversationId) {
          knownConversationId = position.conversationId;
          log(`Antigravity conversation ${knownConversationId}`);
          session.updateMetadata((current) => ({ ...current, agyConversationId: knownConversationId }));
        }
        if (response) savePosition(stateDir, { happySessionId: response.id, position });
      },
      user: (text) => session.sendSessionProtocolMessage(createEnvelope('user', { t: 'text', text })),
      text: (message, streamId) => session.sendAgentMessage('gemini', { type: 'message', message, streamId, append: true }),
      toolCall: (callId, { name, input }) => session.sendAgentMessage('gemini', { type: 'tool-call', callId, name, input, id: randomUUID() }),
      toolResult: (callId, output, isError) => session.sendAgentMessage('gemini', { type: 'tool-result', callId, output, isError, id: randomUUID() }),
      notice: (text) => session.sendSessionProtocolMessage(createEnvelope('agent', { t: 'service', text })),
      busy: (next, stopped) => {
        busy = next;
        session.keepAlive(busy, 'remote');
        session.sendAgentMessage('gemini', { type: busy ? 'task_started' : stopped ? 'turn_aborted' : 'task_complete', id: randomUUID() });
        if (!busy) session.sendSessionEvent({ type: 'ready' });
      },
    },
  });

  const models = listModels().then(({ models, defaultModel }) => {
    session.updateMetadata((current) => ({ ...current, models, currentModelCode: chat.model ?? defaultModel }));
    return { codes: new Set(models.map(({ code }) => code)), defaultModel };
  });
  const selectModel = async (requested: string | null) => {
    const { codes, defaultModel } = await models;
    // The new-chat screen can offer names this account does not have.
    const model = requested && codes.has(requested) ? requested : undefined;
    if (model === chat.model) return;
    chat.model = model;
    session.updateMetadata((current) => ({ ...current, currentModelCode: model ?? defaultModel }));
  };
  if (opts.model) await selectModel(opts.model);

  session.onFileEvent((event) => {
    const { ref, mimeType, name } = event.content.data.ev;
    session.trackAttachmentDownload(
      session.downloadAndDecryptAttachment(ref)
        .then((data) => (data ? { data, mimeType: mimeType ?? 'image/jpeg', name } : null))
        .catch((error) => {
          logger.debug('[antigravity] Could not download an attachment:', error);
          return null;
        }),
    );
  });

  // Messages keep their order while an earlier one still waits for its attachments.
  let received = Promise.resolve();
  session.onUserMessage((message) => {
    const attachments = session.drainAttachmentsForUserMessage();
    received = received.then(async () => {
      if (message.meta?.model !== undefined) await selectModel(message.meta.model);
      // `agy` takes only text here, and opens images by their path.
      const files = (await attachments).map(({ data, name }) => {
        const path = join(attachmentsDir, `${randomUUID()}${extname(name) || '.jpg'}`);
        writeFileSync(path, data, { mode: 0o600 });
        return `Attached file: ${path}`;
      });
      const text = [message.content.text?.trim(), ...files].filter(Boolean).join('\n\n');
      if (!text) return;
      if (!conversation) setFirstTitle(message.content.text?.trim() || 'Image');
      chat.send(text);
    });
  });
  let titled = reopened !== null;
  function setFirstTitle(text: string): void {
    if (titled) return;
    titled = true;
    session.updateMetadata((current) => ({ ...current, summary: current.summary ?? titleFor(text) }));
  }

  session.rpcHandlerManager.registerHandler('abort', async () => chat.stop());
  const { promise: ended, resolve: end } = Promise.withResolvers<'stopped' | 'archived'>();
  registerKillSessionHandler(session.rpcHandlerManager, async () => end('archived'));
  process.once('SIGTERM', () => end('stopped'));
  process.once('SIGINT', () => end('stopped'));

  session.keepAlive(busy, 'remote');
  const keepAlive = setInterval(() => session.keepAlive(busy, 'remote'), KEEP_ALIVE_MS);
  chat.start();

  const reason = await ended;
  await chat.close();
  clearInterval(keepAlive);
  reconnectionHandle?.cancel();
  if (reason === 'archived') {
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
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'conversation';
}

function titleFor(text: string | undefined): { text: string; updatedAt: number } | undefined {
  const line = text?.split('\n')[0].trim();
  if (!line) return undefined;
  return { text: line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1).trimEnd()}…` : line, updatedAt: Date.now() };
}

/** The chat the daemon asks this process to continue, when it reopens a closed one. */
function reopenedSession(metadata: Session['metadata'], agentState: Session['agentState']): Session | null {
  const { env } = process;
  const id = env.HAPPY_RECONNECT_SESSION_ID;
  const key = env.HAPPY_RECONNECT_ENCRYPTION_KEY;
  const variant = env.HAPPY_RECONNECT_ENCRYPTION_VARIANT;
  if (!id || !key || (variant !== 'legacy' && variant !== 'dataKey')) return null;
  return {
    id,
    seq: Number(env.HAPPY_RECONNECT_SEQ ?? 0),
    encryptionKey: decodeBase64(key),
    encryptionVariant: variant,
    metadata,
    metadataVersion: Number(env.HAPPY_RECONNECT_METADATA_VERSION ?? 0),
    agentState,
    agentStateVersion: Number(env.HAPPY_RECONNECT_AGENT_STATE_VERSION ?? 0),
  };
}

/** Where this chat left off in the conversation. Another chat starts with the latest messages. */
function savedPosition(stateDir: string, conversationId: string, happySessionId: string): Position | undefined {
  try {
    const saved = savedSchema.parse(JSON.parse(readFileSync(join(stateDir, `${conversationId}.json`), 'utf8')));
    return saved.happySessionId === happySessionId ? saved.position : undefined;
  } catch {
    return undefined;
  }
}

function savePosition(stateDir: string, saved: z.infer<typeof savedSchema>): void {
  const path = join(stateDir, `${saved.position.conversationId}.json`);
  writeFileSync(`${path}.tmp`, JSON.stringify(saved), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
