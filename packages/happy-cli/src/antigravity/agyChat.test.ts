import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgyChat, type Position } from './agyChat';
import { parseConversations } from './agyCli';
import { appTool, questionText } from './agyTools';

const ID = '11111111-2222-3333-4444-555555555555';

/** Stands in for `agy`: answers "echo: <message>", with a tool call for "edit", and hangs on "slow". */
const FAKE_AGY = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const dir = process.env.FAKE_AGY_DIR, id = '${ID}';
const logs = path.join(dir, 'brain', id, '.system_generated', 'logs');
fs.mkdirSync(logs, { recursive: true });
const file = path.join(logs, 'transcript_full.jsonl');
const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\\n').filter(Boolean) : []);
let step = lines().length;
const keep = (type, more) => fs.appendFileSync(file, JSON.stringify({ step_index: step, type, status: 'DONE', ...more }) + '\\n');
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const update = (more) => out({ event: 'step_update', step_update: { step_index: step, ...more } });
fs.appendFileSync(path.join(dir, 'starts'), process.argv.slice(2).join(' ') + '\\n');
out({ event: 'init', conversation_id: id, init: {} });
process.on('SIGINT', () => {
  out({ event: 'result', result: { status: 'ERROR', error: 'interrupted' } });
  process.exit(1);
});
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const text = JSON.parse(line).message.content;
  keep('USER_INPUT', { content: '<USER_REQUEST>\\n' + text + '\\n</USER_REQUEST>' });
  update({ state: 'DONE', step_type: 'user_input' }); step++;
  if (text === 'fail') {
    out({ event: 'result', result: { status: 'ERROR', error: 'quota used up' } });
    process.exit(3);
  }
  if (text === 'edit' || text === 'slow') {
    keep('PLANNER_RESPONSE', { tool_calls: [{ name: 'edit_file', args: { Path: '/a', Target: 'x', Replacement: 'y' } }] }); step++;
    const tool = { step_type: 'tool', tool_name: 'edit_file', tool_info: { parameters: { Path: '/a' } } };
    update({ state: 'ACTIVE', ...tool });
    if (text === 'slow') return;
    keep('GENERIC', { content: 'ok' });
    update({ state: 'DONE', ...tool }); step++;
  }
  update({ state: 'ACTIVE', step_type: 'agent_response', text_delta: 'echo: ' });
  update({ state: 'DONE', step_type: 'agent_response', text_delta: text });
  keep('PLANNER_RESPONSE', { content: 'echo: ' + text }); step++;
  out({ event: 'result', result: { status: 'SUCCESS' } });
});
`;

let dir: string;
let transcript: string;
let seen: string[];
let position: Position | undefined;
let heldBy: string | null;
let chat: AgyChat | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agy-chat-'));
  writeFileSync(join(dir, 'agy'), FAKE_AGY, { mode: 0o755 });
  const logs = join(dir, 'brain', ID, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  transcript = join(logs, 'transcript_full.jsonl');
  vi.stubEnv('FAKE_AGY_DIR', dir);
  seen = [];
  position = undefined;
  heldBy = null;
});
afterEach(async () => {
  await chat?.close();
  chat = undefined;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function open(conversationId?: string, from?: Position): AgyChat {
  const streams = new Map<string, number>();
  chat = new AgyChat({
    binary: join(dir, 'agy'), cwd: dir, dataDir: dir, conversationId, position: from,
    openElsewhere: async () => heldBy,
    events: {
      position: (next) => { position = next; },
      user: (text) => seen.push(`user ${text}`),
      text: (text, streamId) => {
        const at = streams.get(streamId);
        if (at === undefined) streams.set(streamId, seen.push(`text ${text}`) - 1);
        else seen[at] += text;
      },
      toolCall: (callId, { name, input }) => seen.push(`call ${callId.split('-').at(-1)} ${name} ${JSON.stringify(input)}`),
      toolResult: (callId, output) => seen.push(`result ${callId.split('-').at(-1)} ${output}`),
      notice: (text) => seen.push(`notice ${text}`),
      busy: (busy, stopped) => seen.push(busy ? 'busy' : stopped ? 'stopped' : 'idle'),
    },
  });
  chat.start();
  return chat;
}
const until = (line: string) => vi.waitFor(() => expect(seen).toContain(line), { timeout: 5_000 });
const starts = () => readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n');
const writeElsewhere = (entries: Array<Record<string, unknown>>) =>
  appendFileSync(transcript, entries.map((entry) => `${JSON.stringify({ status: 'DONE', ...entry })}\n`).join(''));

describe('AgyChat', () => {
  it('streams the answer and shows the full edit of a tool call', async () => {
    open().send('edit');
    await until('idle');
    expect(seen).toEqual([
      'busy',
      'call 2 Edit {"file_path":"/a","old_string":"x","new_string":"y"}',
      'result 2 ',
      'text echo: edit',
      'idle',
    ]);
    expect(position).toMatchObject({ conversationId: ID, step: 3 });
  });

  it('sends messages typed during a turn afterwards, through the same process', async () => {
    const chat = open();
    chat.send('one');
    await vi.waitFor(() => expect(seen).toContain('text echo: one'));
    chat.send('two');
    chat.send('three');
    await vi.waitFor(() => expect(seen.filter((line) => line.startsWith('text')).join()).toMatch(/two[\s\S]*three/));
    expect(starts()).toHaveLength(1);
  });

  it('stops a running turn and continues the same conversation with the next message', async () => {
    const chat = open();
    chat.send('slow');
    await vi.waitFor(() => expect(seen.at(-1)).toMatch(/^call 2/));
    chat.stop();
    await until('stopped');
    expect(seen).toContain('result 2 Stopped');
    expect(seen.join()).not.toContain('notice');
    chat.send('again');
    await until('text echo: again');
    expect(starts()[1]).toContain(`--conversation ${ID}`);
  });

  it('reports a failed turn and recovers', async () => {
    const chat = open();
    chat.send('fail');
    await until('notice Antigravity could not answer: quota used up');
    await until('idle');
    chat.send('again');
    await until('text echo: again');
  });

  it('reports a missing agy', async () => {
    rmSync(join(dir, 'agy'));
    open().send('hi');
    await vi.waitFor(() => expect(seen.join()).toMatch(/notice Antigravity stopped before it finished.*ENOENT/));
    await until('idle');
  });

  it('starts a new process for another model', async () => {
    const chat = open();
    chat.send('one');
    await until('idle');
    chat.model = 'gemini-x';
    chat.send('two');
    await until('text echo: two');
    expect(starts()[1]).toContain('--model gemini-x');
    expect(seen.join()).not.toContain('notice');
  });

  it('shows recent history once and nothing twice after a restart', async () => {
    writeElsewhere(Array.from({ length: 12 }, (_, i) => [
      { step_index: i * 2, type: 'USER_INPUT', content: `<USER_REQUEST>\nq${i}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>` },
      { step_index: i * 2 + 1, type: 'PLANNER_RESPONSE', content: `a${i}` },
    ]).flat());
    const first = open(ID);
    expect(seen.filter((line) => line !== 'busy' && line !== 'idle')).toEqual(
      Array.from({ length: 10 }, (_, i) => [`user q${i + 2}`, `text a${i + 2}`]).flat());
    first.send('hi');
    await until('text echo: hi');
    await vi.waitFor(() => expect(seen.at(-1)).toBe('idle'));
    await first.close();
    seen = [];
    open(ID, position);
    expect(seen).toEqual([]);
  });

  it('shows a turn from another window and reloads before sending its own', async () => {
    const chat = open();
    chat.send('one');
    await until('idle');
    writeElsewhere([
      { step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>\nfrom the web\n</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls', toolSummary: 'List' } }] },
      { step_index: 4, type: 'GENERIC', content: 'Created At: a\nCompleted At: b\nCommand exited with code 0.' },
      { step_index: 5, type: 'PLANNER_RESPONSE', content: 'done there' },
    ]);
    await vi.waitFor(() => expect(seen).toContain('text done there'), { timeout: 5_000 });
    expect(seen.slice(seen.indexOf('user from the web'), seen.indexOf('text done there') + 1)).toEqual([
      'user from the web', 'call 4 Bash {"command":"ls","description":"List"}', 'result 4 Command exited with code 0.', 'text done there',
    ]);
    chat.send('two');
    await until('text echo: two');
    expect(starts()).toHaveLength(2);
  });

  it('holds a message while the conversation is open elsewhere', async () => {
    heldBy = 'Antigravity remote control';
    const chat = open(ID);
    chat.send('wait');
    await vi.waitFor(() => expect(seen.at(-1)).toMatch(/^(notice This conversation is open in Antigravity remote control|idle)/));
    expect(seen.filter((line) => line.startsWith('notice'))).toHaveLength(1);
    heldBy = null;
    await until('text echo: wait');
  });
});

describe('Antigravity output', () => {
  it('reads the conversation list', () => {
    expect(parseConversations(`Saved conversations: 2\n\nID  SIZE  MODIFIED  STATUS  TITLE\n${ID}  62.7 MB   2027-01-01 16:08  active  CJA fork\n`))
      .toEqual([{ id: ID, title: 'CJA fork' }]);
  });

  it('maps several edits, plan steps and unknown tools', () => {
    expect(appTool('edit_file', { Path: '/a', Edits: [{ Target: 'x', Replacement: 'y' }] }))
      .toEqual({ name: 'MultiEdit', input: { file_path: '/a', edits: [{ old_string: 'x', new_string: 'y' }] } });
    expect(appTool('update_steps', { steps: [{ title: 'Read', status: 'done' }, { title: 'Fix', status: 'in_progress' }] }).input)
      .toEqual({ todos: [{ content: 'Read', status: 'completed' }, { content: 'Fix', status: 'in_progress' }] });
    expect(appTool('manage_task', { Action: 'status' })).toEqual({ name: 'AntigravityStep', input: { verb: 'Manage task', title: 'status' } });
    expect(questionText({ questions: [{ question: 'Red or blue?', options: ['Red', 'Blue'] }] })).toBe('**Red or blue?**\n- Red\n- Blue');
  });
});
