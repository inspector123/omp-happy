/**
 * One running `agy --input-format stream-json --output-format stream-json` process:
 * a JSON message per line in, a JSON event per line out, one turn at a time.
 * Format: https://antigravity.google/docs/cli/headless/
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { augmentedPathEnv } from '@/omp/ompUsage';
import { homedir } from 'node:os';

const INTERRUPT_LIMIT_MS = 5_000;
const STDERR_CHARS = 2_000;

const stepSchema = z.object({
  step_index: z.number(),
  state: z.string(),
  step_type: z.string(),
  tool_name: z.string().optional(),
  text_delta: z.string().optional(),
  tool_info: z.object({
    parameters: z.record(z.string(), z.unknown()).optional(),
    output: z.unknown().optional(),
    error: z.object({ message: z.string().optional() }).optional(),
  }).optional(),
});
const resultSchema = z.object({ status: z.string(), error: z.string().optional() });
const eventSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('init'), conversation_id: z.string() }),
  z.object({ event: z.literal('step_update'), step_update: stepSchema }),
  z.object({ event: z.literal('result'), result: resultSchema }),
]);

export type AgyStep = z.infer<typeof stepSchema>;
export type AgyResult = z.infer<typeof resultSchema>;

export type AgyProcessOptions = {
  binary: string;
  cwd: string;
  /** Continues this conversation; without it `agy` starts a new one and reports its id. */
  conversationId?: string;
  model?: string;
  onInit: (conversationId: string) => void;
  onStep: (step: AgyStep) => void;
  onResult: (result: AgyResult) => void;
  /** Called once, after the last event. `reason` holds what the process printed to stderr. */
  onExit: (reason: string) => void;
};

export class AgyProcess {
  readonly exited: Promise<void>;
  private readonly child: ChildProcessWithoutNullStreams;
  private stderr = '';

  constructor(opts: AgyProcessOptions) {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (opts.conversationId) args.push('--conversation', opts.conversationId);
    if (opts.model) args.push('--model', opts.model);
    const child = spawn(opts.binary, args, { cwd: opts.cwd, env: augmentedPathEnv(process.env, homedir()) });
    this.child = child;

    createInterface({ input: child.stdout }).on('line', (line) => {
      const event = parseEvent(line);
      if (event?.event === 'init') opts.onInit(event.conversation_id);
      if (event?.event === 'step_update') opts.onStep(event.step_update);
      if (event?.event === 'result') opts.onResult(event.result);
    });
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      this.stderr = (this.stderr + text).slice(-STDERR_CHARS);
    });
    // Writing to a process that has just died fails here; `close` reports the death.
    child.stdin.on('error', () => undefined);

    const { promise, resolve } = Promise.withResolvers<void>();
    this.exited = promise;
    child.once('error', (error) => {
      this.stderr = error.message;
      // A binary that could not be started never emits `close`.
      if (child.pid === undefined) finish();
    });
    child.once('close', () => finish());
    const finish = () => {
      resolve();
      opts.onExit(this.stderr.trim());
    };
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  send(text: string): void {
    this.child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: text } })}\n`);
  }

  /** Ends the running turn and the process; the conversation can be continued by a new process. */
  interrupt(): Promise<void> {
    this.child.kill('SIGINT');
    const timer = setTimeout(() => this.child.kill('SIGKILL'), INTERRUPT_LIMIT_MS);
    return this.exited.finally(() => clearTimeout(timer));
  }
}

function parseEvent(line: string): z.infer<typeof eventSchema> | null {
  try {
    return eventSchema.safeParse(JSON.parse(line)).data ?? null;
  } catch {
    return null;
  }
}
