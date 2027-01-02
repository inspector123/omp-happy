/**
 * One Antigravity conversation: sends messages through `agy`, reports the answer while
 * it is being written, and picks up turns typed in other Antigravity windows.
 */

import { randomUUID } from 'node:crypto';
import { AgyProcess, type AgyResult, type AgyStep } from './agyProcess';
import { appTool, questionText, type AppTool } from './agyTools';
import { callsByStep, toolOutput, Transcript, typedText, type ToolCall, type TranscriptEntry } from './agyTranscript';

const POLL_MS = 2_000;
const HISTORY_MESSAGES = 10;
/** A turn in another window that wrote nothing for this long is not shown as running. */
const QUIET_LIMIT_MS = 10 * 60_000;

/** How far the conversation is already shown. */
export type Position = { conversationId: string; offset: number; step: number };

export type AgyChatEvents = {
  position: (position: Position) => void;
  /** A message typed in another Antigravity window. */
  user: (text: string) => void;
  /** Pieces with the same `streamId` belong to one message. */
  text: (text: string, streamId: string) => void;
  toolCall: (callId: string, tool: AppTool) => void;
  toolResult: (callId: string, output: string, isError: boolean) => void;
  notice: (text: string) => void;
  busy: (busy: boolean, stopped: boolean) => void;
};

export type AgyChatOptions = {
  binary: string;
  cwd: string;
  dataDir: string;
  conversationId?: string;
  /** Where an earlier run left off; without it the latest messages are shown first. */
  position?: Position;
  openElsewhere: (conversationId: string, ownPid?: number) => Promise<string | null>;
  events: AgyChatEvents;
};

type Turn = { id: string; openTools: Set<number>; seenTools: Set<number>; stopped: boolean };

export class AgyChat {
  /** Model for the next message; without it `agy` uses its own default. */
  model?: string;
  private readonly queue: string[] = [];
  private conversationId?: string;
  private transcript?: Transcript;
  private step = -1;
  private agy: AgyProcess | null = null;
  private agyModel?: string;
  /** Transcript offset up to which the running process knows the conversation. */
  private agyKnows = 0;
  /** The process ends by itself after a failed turn and takes no more messages. */
  private agyEnding = false;
  private turn: Turn | null = null;
  private readonly calls = new Map<number, ToolCall>();
  /** When another window last wrote to a turn that has no answer yet. */
  private otherTurnAt: number | null = null;
  private readonly otherTools = new Set<number>();
  private sending = false;
  private blockedBy: string | null = null;
  private busy = false;
  private closed = false;
  private timer?: NodeJS.Timeout;

  constructor(private readonly opts: AgyChatOptions) {
    if (opts.conversationId) this.open(opts.conversationId, opts.position);
  }

  start(): void {
    if (this.transcript && !this.opts.position) this.showHistory();
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.poll();
  }

  send(text: string): void {
    this.queue.push(text);
    void this.sendNext();
  }

  /** Stops the running turn. Without one, drops messages that wait for the conversation to be free. */
  stop(): void {
    if (this.turn) {
      this.turn.stopped = true;
      void this.agy?.interrupt();
      return;
    }
    this.queue.length = 0;
    this.blockedBy = null;
    this.updateBusy(true);
    if (this.busy) this.opts.events.notice('This turn was started in another Antigravity window and can only be stopped there.');
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    if (this.turn) this.turn.stopped = true;
    await this.agy?.interrupt();
    if (this.turn) this.endTurn();
  }

  private open(conversationId: string, position?: Position): void {
    this.conversationId = conversationId;
    this.transcript = new Transcript(this.opts.dataDir, conversationId, position?.offset);
    this.step = position?.step ?? -1;
  }

  private async sendNext(): Promise<void> {
    if (this.sending || this.turn || this.closed || this.queue.length === 0) return;
    this.sending = true;
    try {
      if (!this.blockedBy) this.updateBusy();
      if (this.conversationId) {
        const other = await this.opts.openElsewhere(this.conversationId, this.agy?.pid);
        if (other) {
          if (!this.blockedBy) {
            this.blockedBy = other;
            this.opts.events.notice(`This conversation is open in ${other}. Sending from two places at once would lose messages, so yours waits here and is sent when it is closed there.`);
            this.updateBusy();
          }
          return;
        }
      }
      this.blockedBy = null;
      this.readTranscript();
      if (this.agy && (this.agyEnding || this.agyModel !== this.model || this.agyKnows !== this.transcript?.offset)) {
        await this.agy.interrupt();
      }
      // `stop` or `close` can come in while this waits.
      if (this.closed || this.queue.length === 0) return;
      this.agy ??= this.startProcess();
      this.beginTurn();
      this.agy.send(this.queue.splice(0).join('\n\n'));
    } finally {
      this.sending = false;
      this.updateBusy();
    }
  }

  private startProcess(): AgyProcess {
    this.agyEnding = false;
    this.agyModel = this.model;
    const agy = new AgyProcess({
      binary: this.opts.binary,
      cwd: this.opts.cwd,
      conversationId: this.conversationId,
      model: this.model,
      onInit: (conversationId) => {
        if (this.conversationId !== conversationId) this.open(conversationId);
        this.savePosition();
      },
      onStep: (step) => this.onStep(step),
      onResult: (result) => this.onResult(result),
      onExit: (reason) => {
        if (this.agy === agy) this.agy = null;
        if (this.turn && !this.turn.stopped) this.opts.events.notice(`Antigravity stopped before it finished. ${reason}`.trim());
        if (this.turn) this.endTurn();
      },
    });
    return agy;
  }

  private beginTurn(): Turn {
    this.calls.clear();
    this.turn = { id: randomUUID(), openTools: new Set(), seenTools: new Set(), stopped: false };
    this.updateBusy();
    return this.turn;
  }

  private onStep(step: AgyStep): void {
    const turn = this.turn ?? this.beginTurn();
    const { events } = this.opts;
    const index = step.step_index;
    this.step = Math.max(this.step, index);
    if (step.step_type === 'agent_response') {
      if (step.text_delta) events.text(step.text_delta, `${turn.id}-${index}`);
      return;
    }
    if (step.step_type !== 'tool' && step.step_type !== 'unknown') return;
    if (!turn.seenTools.has(index)) {
      turn.seenTools.add(index);
      this.readTranscript();
      const call = this.calls.get(index);
      if (call?.name === 'ask_question') {
        this.showQuestion(call);
        return;
      }
      const name = step.tool_name ?? call?.name;
      if (!name) return;
      turn.openTools.add(index);
      events.toolCall(this.callId(index), appTool(name, call?.name === name ? call.args : step.tool_info?.parameters ?? {}));
    }
    if (step.state === 'ACTIVE' || !turn.openTools.delete(index)) return;
    const { output, error } = step.tool_info ?? {};
    const text = error?.message ?? (typeof output === 'string' ? output : '');
    events.toolResult(this.callId(index), text, error !== undefined || failedCommand(text));
  }

  private onResult(result: AgyResult): void {
    if (result.status !== 'SUCCESS') {
      this.agyEnding = true;
      // An idle process also reports an error when it is told to quit.
      if (this.turn && !this.turn.stopped) this.opts.events.notice(`Antigravity could not answer: ${result.error || result.status}`);
    }
    this.endTurn();
  }

  private endTurn(): void {
    const turn = this.turn;
    if (!turn) return;
    this.readTranscript();
    for (const index of turn.openTools) {
      this.opts.events.toolResult(this.callId(index), turn.stopped ? 'Stopped' : 'Still running in the background', false);
    }
    this.agyKnows = this.transcript?.offset ?? 0;
    this.savePosition();
    this.turn = null;
    if (this.queue.length === 0) this.updateBusy(turn.stopped);
    void this.sendNext();
  }

  private poll(): void {
    this.readTranscript();
    this.updateBusy();
    if (this.blockedBy) void this.sendNext();
  }

  /** Reads what was added to the transcript and shows what did not come through our own process. */
  private readTranscript(): void {
    const entries = this.transcript?.read() ?? [];
    if (entries.length === 0) return;
    for (const entry of entries) {
      for (const [step, call] of callsByStep(entry)) this.calls.set(step, call);
      if (!this.turn) this.showEntry(entry);
    }
    this.savePosition();
  }

  private showHistory(): void {
    const entries = this.transcript?.read() ?? [];
    const typed = entries.flatMap((entry, index) => (entry.type === 'USER_INPUT' ? [index] : []));
    for (const entry of entries.slice(typed.at(-HISTORY_MESSAGES) ?? 0)) this.showEntry(entry);
    this.savePosition();
  }

  private showEntry(entry: TranscriptEntry): void {
    const { events } = this.opts;
    const index = entry.step_index;
    const isNew = index > this.step;
    // A rewound conversation continues from an earlier step.
    if (!isNew && entry.type !== 'USER_INPUT') return;
    this.step = index;
    const at = Date.parse(entry.created_at ?? '') || Date.now();
    if (entry.type === 'USER_INPUT') {
      events.user(typedText(entry));
      this.otherTurnAt = at;
    } else if (entry.type === 'PLANNER_RESPONSE') {
      if (entry.content) events.text(entry.content, randomUUID());
      const calls = entry.status === 'CANCELED' ? [] : callsByStep(entry);
      for (const [step, call] of calls) {
        if (call.name === 'ask_question') {
          this.showQuestion(call);
          continue;
        }
        this.otherTools.add(step);
        events.toolCall(this.callId(step), appTool(call.name, call.args));
      }
      this.otherTurnAt = calls.length > 0 ? at : null;
    } else if (this.otherTools.delete(index)) {
      const output = toolOutput(entry);
      events.toolResult(this.callId(index), output, entry.status === 'ERROR' || failedCommand(output));
      this.otherTurnAt = at;
    } else if (entry.type === 'ERROR_MESSAGE' && entry.error) {
      events.notice(entry.error);
    }
  }

  private showQuestion(call: ToolCall): void {
    const text = questionText(call.args);
    if (text) this.opts.events.text(text, randomUUID());
  }

  private updateBusy(stopped = false): void {
    const otherTurn = this.otherTurnAt !== null && Date.now() - this.otherTurnAt < QUIET_LIMIT_MS;
    const busy = this.turn !== null || otherTurn || (this.queue.length > 0 && !this.blockedBy);
    if (busy === this.busy) return;
    this.busy = busy;
    this.opts.events.busy(busy, stopped);
  }

  private savePosition(): void {
    if (!this.conversationId || !this.transcript) return;
    this.opts.events.position({ conversationId: this.conversationId, offset: this.transcript.offset, step: this.step });
  }

  private callId(step: number): string {
    return `agy-${this.conversationId}-${step}`;
  }
}

function failedCommand(output: string): boolean {
  return /^(?:Duration: .*\n)?Command exited with code (?!0\b)/.test(output);
}
