/** One-off questions to the Antigravity CLI and its data folder. */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { logger } from '@/ui/logger';

const run = promisify(execFile);
const COMMAND_LIMIT_MS = 20_000;
const CONVERSATION_ROW = /^([0-9a-f]{8}-[0-9a-f-]{27})\s+\S+\s+\S+\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+\S+\s+(.+?)\s*$/;

export type AgyConversation = { id: string; title: string };
export type AgyModel = { code: string; value: string };

export function agyBinary(): string {
  const local = join(homedir(), '.local', 'bin', 'agy');
  return process.env.AGY_BIN || (existsSync(local) ? local : 'agy');
}

export function agyDataDir(): string {
  return process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity-cli');
}

/** Finds a saved conversation by id, by title, or by a part of its title (newest first). */
export async function findConversation(wanted: string): Promise<AgyConversation | null> {
  const { stdout } = await run(agyBinary(), ['conversations', 'list'], { timeout: COMMAND_LIMIT_MS });
  const conversations = parseConversations(stdout);
  const title = wanted.toLowerCase();
  return conversations.find((item) => item.id === wanted)
    ?? conversations.find((item) => item.title.toLowerCase() === title)
    ?? conversations.find((item) => item.title.toLowerCase().includes(title))
    ?? null;
}

export function parseConversations(output: string): AgyConversation[] {
  return output.split('\n').flatMap((line) => {
    const row = CONVERSATION_ROW.exec(line.trim());
    return row ? [{ id: row[1], title: row[2] }] : [];
  });
}

const modelAnswerSchema = z.object({ command: z.object({ data: z.object({ id: z.string() }) }) });

/** The models this account can use and the one `agy` picks by itself. */
export async function listModels(): Promise<{ models: AgyModel[]; defaultModel?: string }> {
  try {
    const [list, current] = await Promise.all([
      run(agyBinary(), ['models'], { timeout: COMMAND_LIMIT_MS }),
      run(agyBinary(), ['--output-format', 'json', '-p', '/model'], { timeout: COMMAND_LIMIT_MS }),
    ]);
    const models = list.stdout.split('\n').flatMap((line) => {
      const [code, value] = line.split('\t');
      return code && value ? [{ code, value: value.trim() }] : [];
    });
    return { models, defaultModel: modelAnswerSchema.parse(JSON.parse(current.stdout)).command.data.id };
  } catch (error) {
    logger.debug('[antigravity] Could not list models:', error);
    return { models: [] };
  }
}

/**
 * Names the other program that has the conversation open, if any. Antigravity programs
 * hold a lock file while they do. Each keeps its own copy of the conversation and writes
 * it back, so two of them sending messages overwrite each other.
 */
export async function openElsewhere(conversationId: string, ownPid?: number): Promise<string | null> {
  const lock = join(agyDataDir(), 'presence', `${conversationId}.lock`);
  // `fuser` fails when nothing has the file open.
  const { stdout } = await run('fuser', [lock]).catch(() => ({ stdout: '' }));
  const pid = stdout.trim().split(/\s+/).find((item) => /^\d+$/.test(item) && Number(item) !== ownPid);
  if (!pid) return null;
  const { stdout: command } = await run('ps', ['-o', 'args=', '-p', pid]).catch(() => ({ stdout: '' }));
  return command.includes('remote-control') ? 'Antigravity remote control' : 'another Antigravity window';
}
