/**
 * Reads the transcript `agy` keeps for every conversation on this machine. It has what
 * the event stream leaves out: earlier messages, turns typed in another Antigravity
 * window, and the full arguments of each tool call.
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const entrySchema = z.object({
  step_index: z.number(),
  type: z.string(),
  status: z.string(),
  created_at: z.string().optional(),
  content: z.string().optional(),
  error: z.string().optional(),
  tool_calls: z.array(z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) })).optional(),
});

export type TranscriptEntry = z.infer<typeof entrySchema>;
export type ToolCall = NonNullable<TranscriptEntry['tool_calls']>[number];

export class Transcript {
  private readonly file: string;

  /** `offset` is how far the file was read, in bytes. */
  constructor(dataDir: string, conversationId: string, public offset = 0) {
    this.file = join(dataDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  }

  /** Entries written since the last call. */
  read(): TranscriptEntry[] {
    let fd: number;
    try {
      fd = openSync(this.file, 'r');
    } catch {
      // Written with the first step of a conversation.
      return [];
    }
    try {
      const { size } = fstatSync(fd);
      // A rewound conversation is written again from an earlier step.
      if (size < this.offset) this.offset = 0;
      if (size === this.offset) return [];
      const bytes = Buffer.alloc(size - this.offset);
      const length = readSync(fd, bytes, 0, bytes.length, this.offset);
      // The last line can be half written.
      const end = bytes.subarray(0, length).lastIndexOf(0x0a) + 1;
      this.offset += end;
      return bytes.toString('utf8', 0, end).split('\n').flatMap(parseEntry);
    } finally {
      closeSync(fd);
    }
  }
}

function parseEntry(line: string): TranscriptEntry[] {
  try {
    const entry = entrySchema.safeParse(JSON.parse(line));
    return entry.success ? [entry.data] : [];
  } catch {
    return [];
  }
}

/** What the user typed, without the context Antigravity adds around it. */
export function typedText(entry: TranscriptEntry): string {
  const content = entry.content ?? '';
  return (/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content)?.[1] ?? content).trim();
}

/** A tool's output, without the two timestamp lines Antigravity puts before it. */
export function toolOutput(entry: TranscriptEntry): string {
  return entry.error ?? (entry.content ?? '').replace(/^Created At: .*\n(?:Completed At: .*\n?)?/, '');
}

/** The tool calls of a model step, keyed by the step each one runs in. */
export function callsByStep(entry: TranscriptEntry): Array<[step: number, call: ToolCall]> {
  return (entry.tool_calls ?? []).map((call, index) => [entry.step_index + 1 + index, call]);
}
