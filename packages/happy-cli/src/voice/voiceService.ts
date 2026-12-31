import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { z } from 'zod';
import type { MessageMeta } from '@/api/types';
import type { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import type { OmpModelOption } from '@/omp/ompModels';
import { logger } from '@/ui/logger';
import { readActivity } from './activity';
import type { ChatIndex } from './chatIndex';
import type { HappyChat } from './happyChats';
import type { RunToolCall } from './ompGateway';
import { describeQuestion, interpretAnswer, type Answers, type PendingQuestion } from './questions';
import {
    CANDIDATE_LIMIT, resolveAnswer, routeTranscript, speakableTitle,
    type RouterChat, type RouterDecision, type Target,
} from './router';
import { modelDisplayName, resolveSpokenModel } from './spokenModel';

const DIALOG_TTL_MS = 2 * 60_000;
const REPLY_POLL_MS = 5_000;
/** The thread index is written shortly after a run ends. */
const INDEX_SETTLE_MS = 750;
const REPLY_GIVE_UP_MS = 12 * 60 * 60_000;
/** "Play last message" repeats what was announced within this time. Later it means the newest reply in any chat. */
const REPLAY_WINDOW_MS = 30 * 60_000;
/** An overview covers working chats and those that changed within this time. */
const OVERVIEW_WINDOW_MS = 30 * 60_000;
const OVERVIEW_CHATS = 4;
/** A chat whose last step never finished counts as working until its file has been quiet this long. */
const STALLED_AFTER_MS = 15 * 60_000;
const SPOKEN_REPLY_MODEL = 'anthropic/claude-haiku-5-5';
/** About eight seconds of speech. A longer reply is condensed first. */
const SHORT_REPLY_CHARS = 130;

type RoutedAction = Extract<RouterDecision, { action: 'send' | 'new_chat' | 'fork' | 'switch_model' }>;

/** A decision that is carried out once the user has heard it and not objected. */
type Executable = RoutedAction | { action: 'answer'; target: Target; questionId: string; answers: Answers };

interface Dialog {
    id: string;
    transcript: string;
    said: string;
    /** Null when a question was asked and there is nothing to carry out yet. */
    decision: Executable | null;
    at: number;
}

const awaitedReplySchema = z.object({
    happySessionId: z.string(),
    ompSessionId: z.string(),
    name: z.string(),
    message: z.string(),
    sentAt: z.number(),
    /** Id of the last question that was announced or answered. */
    questionId: z.string().nullable(),
});

type AwaitedReply = z.infer<typeof awaitedReplySchema>;

const voiceEventSchema = z.object({
    id: z.string(),
    ompSessionId: z.string(),
    kind: z.enum(['reply', 'question', 'failed']),
    happySessionId: z.string(),
    name: z.string(),
    /** What to say when nothing else is playing, or when the user asks for it. */
    say: z.string(),
});

export type VoiceEvent = z.infer<typeof voiceEventSchema>;

const latestSchema = z.object({
    event: voiceEventSchema,
    at: z.number(),
    /** When the chat finished the reply. */
    endedAt: z.number(),
});

/** What has to outlive a restart, so no answer goes missing. */
export const savedRepliesSchema = z.object({
    awaited: z.array(awaitedReplySchema),
    unheard: z.array(voiceEventSchema),
    latest: latestSchema.nullable(),
    /** When each chat's last run ended, by Happy session id. */
    finishedAt: z.record(z.string(), z.number()),
});

export type SavedReplies = z.infer<typeof savedRepliesSchema>;

export interface TurnResult {
    transcript: string;
    say: string;
    /**
     * confirm: carry out `dialogId` unless the user objects.
     * commit: carry out `dialogId` now, because the user already agreed.
     * listen: a question was asked.
     * done: nothing more.
     */
    next: 'confirm' | 'commit' | 'listen' | 'done';
    dialogId?: string;
    happySessionId?: string;
}

export interface VoiceServiceDeps {
    listChats: () => Promise<HappyChat[]>;
    /** The shared, long-lived index reader. Null when this machine has no thread index. */
    index: () => Promise<ChatIndex | null>;
    runToolCall: RunToolCall;
    listModels: () => Promise<OmpModelOption[]>;
    spawn: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
    resume: (happySessionId: string) => Promise<SpawnSessionResult>;
    send: (chat: Pick<HappyChat, 'happySessionId' | 'key'>, text: string, meta: MessageMeta) => Promise<void>;
    setModel: (chat: HappyChat, model: string, makeDefault: boolean) => Promise<void>;
    pendingQuestion: (chat: HappyChat) => Promise<PendingQuestion | null>;
    answerQuestion: (chat: HappyChat, questionId: string, answers: Answers) => Promise<void>;
    isBusy: (happySessionId: string) => boolean;
    loadReplies?: () => SavedReplies | null;
    saveReplies?: (saved: SavedReplies) => void;
    now?: () => number;
}

const spokenReplySchema = z.object({ spoken: z.string() });

/** Turns transcripts into chat actions and collects the replies to them. */
export class VoiceService {
    private dialog: Dialog | null = null;
    /** Chat the last voice action went to. Newer typing in another chat takes over. */
    private lastTarget: { ompSessionId: string; at: number } | null = null;
    /** Oldest first. A chat can owe several, because messages queue up behind its current work. */
    private awaited: AwaitedReply[] = [];
    private readonly unheard = new Map<string, VoiceEvent>();
    /** What chats are waiting to hear, by Happy session id. */
    private readonly questions = new Map<string, string>();
    /** Ids of questions that were answered by voice. Their chat may not show that until its run ends. */
    private readonly answered = new Set<string>();
    /** Kept after it was heard, for "play last message". */
    private latest: z.infer<typeof latestSchema> | null = null;
    /** When each chat's last run ended, by Happy session id. */
    private readonly finishedAt = new Map<string, number>();
    /** Chats whose run ended since the service started. Whether the others are working is read from their session file. */
    private readonly tracked = new Set<string>();
    private readonly listeners = new Set<() => void>();
    private pollTimer: NodeJS.Timeout | undefined;
    private readonly now: () => number;

    constructor(private readonly deps: VoiceServiceDeps) {
        this.now = deps.now ?? Date.now;
        const saved = deps.loadReplies?.();
        if (!saved) return;
        this.awaited = saved.awaited;
        this.latest = saved.latest;
        for (const event of saved.unheard) this.unheard.set(event.happySessionId, event);
        for (const [happySessionId, at] of Object.entries(saved.finishedAt)) this.finishedAt.set(happySessionId, at);
        if (this.awaited.length > 0) this.startPolling();
    }

    /** Words worth hinting to the transcriber. */
    async keywords(): Promise<string[]> {
        const { chats } = await this.loadChats();
        return ['OMP', 'herdr', 'fork', ...chats.map((chat) => speakableTitle(chat.title))];
    }

    async handleTranscript(transcript: string, answering?: string): Promise<TurnResult> {
        const heard = this.dialog;
        if (!transcript) {
            // Silence or noise after a confirmation is not an objection.
            return heard?.decision && heard.id === answering
                ? { transcript, say: '', next: 'commit', dialogId: heard.id }
                : { transcript, say: "I didn't catch that.", next: 'done' };
        }
        const { chats, happyByOmpId, index } = await this.loadChats();
        const currentChatId = this.currentChatId(chats);
        const dialog = this.dialog;
        this.dialog = null;
        if (dialog && dialog.id === answering && this.now() - dialog.at < DIALOG_TTL_MS) {
            const answer = await resolveAnswer({
                original: dialog.transcript, said: dialog.said, answer: transcript, chats, currentChatId, now: this.now(),
            }, this.deps.runToolCall);
            logger.debug(`[voice] Answer to "${dialog.decision?.action ?? 'question'}": ${answer.outcome}`);
            switch (answer.outcome) {
                case 'cancel':
                    return { transcript, say: 'Dropped.', next: 'done' };
                case 'accept':
                case 'unrelated':
                    if (dialog.decision) {
                        this.dialog = dialog;
                        return { transcript, say: '', next: 'commit', dialogId: dialog.id };
                    }
                    transcript = `${dialog.transcript} ${transcript}`;
                    break;
                case 'chat':
                    return await this.present(transcript, retarget(dialog, answer.target), happyByOmpId, dialog.transcript);
                case 'new_chat':
                    return await this.present(transcript, {
                        action: 'new_chat', message: messageOf(dialog), model: modelOf(dialog), name: null,
                    }, happyByOmpId, dialog.transcript);
                case 'replace':
                    // A question such as "Which model?" is answered by adding to the original request.
                    if (!dialog.decision) transcript = `${dialog.transcript} ${transcript}`;
                    break;
            }
        }
        const decision = await routeTranscript({
            transcript,
            chats,
            currentChatId,
            now: this.now(),
            search: (keywords, limit) => (index?.search(keywords, { limit: limit * 4 }) ?? [])
                .filter((chat) => happyByOmpId.has(chat.ompSessionId))
                .slice(0, limit),
        }, this.deps.runToolCall);
        return await this.present(transcript, decision, happyByOmpId, transcript, index);
    }

    /** Carries out a confirmed decision. Returns what went wrong in words, or null. */
    async commit(dialogId: string): Promise<{ error: string | null; happySessionId?: string }> {
        const dialog = this.dialog;
        if (!dialog?.decision || dialog.id !== dialogId) return { error: 'That message has expired. Please say it again.' };
        this.dialog = null;
        try {
            return { error: null, happySessionId: await this.execute(dialog.decision) };
        } catch (error) {
            logger.debug('[voice] Could not carry out the decision', error);
            return { error: `Not sent. ${error instanceof Error ? error.message : String(error)}` };
        }
    }

    events(): VoiceEvent[] {
        return [...this.unheard.values()];
    }

    /** Resolves when there is an event the caller has not seen, or after the timeout. */
    async waitForEvents(known: readonly string[], timeoutMs: number): Promise<VoiceEvent[]> {
        const hasNew = (): boolean => this.events().some((event) => !known.includes(event.id));
        if (hasNew()) return this.events();
        const { promise, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, timeoutMs);
        const listener = (): void => {
            if (hasNew()) resolve();
        };
        this.listeners.add(listener);
        await promise;
        clearTimeout(timer);
        this.listeners.delete(listener);
        return this.events();
    }

    markHeard(eventId: string): void {
        for (const [happySessionId, event] of this.unheard) {
            if (event.id !== eventId) continue;
            this.unheard.delete(happySessionId);
            // What the user says next is most likely about what they just heard.
            this.lastTarget = { ompSessionId: event.ompSessionId, at: this.now() };
            this.save();
        }
    }

    /** Called when a chat process reports that its run ended. */
    onRunFinished(happySessionId: string): void {
        this.finishedAt.set(happySessionId, this.now());
        this.tracked.add(happySessionId);
        this.save();
        if (!this.owes(happySessionId)) return;
        setTimeout(() => void this.collectReplies(), INDEX_SETTLE_MS).unref();
    }

    close(): void {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
    }

    private async present(
        transcript: string,
        decision: RouterDecision,
        happyByOmpId: Map<string, HappyChat>,
        original: string,
        index: ChatIndex | null = null,
    ): Promise<TurnResult> {
        const done = (say: string, target?: Target): TurnResult => (
            { transcript, say, next: 'done', happySessionId: target && happyByOmpId.get(target.chatId)?.happySessionId }
        );
        const listen = (question: string): TurnResult => {
            this.dialog = { id: randomUUID(), transcript: original, said: question, decision: null, at: this.now() };
            return { transcript, say: question, next: 'listen', dialogId: this.dialog.id };
        };
        switch (decision.action) {
            case 'cancel':
                return done('Dropped.');
            case 'ask':
                return listen(decision.question);
            case 'list_chats': {
                const { chats } = await this.loadChats();
                const names = chats.slice(0, 4).map((chat) => speakableTitle(chat.title));
                return done(names.length > 0 ? `Your latest chats: ${names.join('. ')}.` : 'There are no chats yet.');
            }
            case 'go_to_chat':
                this.lastTarget = { ompSessionId: decision.target.chatId, at: this.now() };
                return done(`Now on ${decision.target.spokenName}.`, decision.target);
            case 'read_reply':
                return await this.readReply(transcript, decision.target, happyByOmpId, index, listen, done);
            case 'replay_last':
                return await this.replayLast(transcript);
            case 'overview':
                return await this.overview(transcript, decision.target);
        }

        const confirm = (said: string, executable: Executable, happySessionId?: string): TurnResult => {
            this.dialog = { id: randomUUID(), transcript: original, said, decision: executable, at: this.now() };
            return { transcript, say: said, next: 'confirm', dialogId: this.dialog.id, happySessionId };
        };
        const chat = 'target' in decision ? happyByOmpId.get(decision.target.chatId) : undefined;
        const pending = decision.action === 'send' && chat ? await this.openQuestion(chat) : null;
        if (decision.action === 'send' && pending && !pending.isPassword) {
            const { target } = decision;
            const answers = await interpretAnswer(pending.questions, decision.message, this.deps.runToolCall);
            const missing = pending.questions.filter(({ id }) => answers && !(id in answers));
            // The next words are added to these, so together they answer everything.
            if (missing.length > 0) return listen(`Also: ${describeQuestion({ ...pending, questions: missing })}`);
            if (answers) {
                const said = `${target.spokenName}, answering ${Object.values(answers).flat().join(', ')}.`;
                return confirm(said, { action: 'answer', target, questionId: pending.id, answers }, chat?.happySessionId);
            }
        }
        let model: OmpModelOption | null = null;
        if (decision.model) {
            model = resolveSpokenModel(decision.model, await this.deps.listModels());
            if (!model) return listen(`I can't find a model called ${decision.model}. Which model?`);
        }
        const busy = chat !== undefined && this.deps.isBusy(chat.happySessionId);
        const note = pending ? ` It is waiting for ${pending.isPassword ? 'a password' : 'an answer'}, so this comes after that.` : '';
        return confirm(
            describe(decision, model, busy && !pending) + note,
            { ...decision, model: model?.key ?? null } as RoutedAction,
            chat?.happySessionId,
        );
    }

    /** The newest reply in the chats used by voice just now, or in any chat when that was a while ago. */
    async replayLast(transcript = ''): Promise<TurnResult> {
        const { chats, happyByOmpId, index } = await this.loadChats();
        const recent = this.latest && this.now() - this.latest.at < REPLAY_WINDOW_MS ? this.latest : null;
        const candidates = recent
            ? [recent.event.ompSessionId, this.lastTarget?.ompSessionId]
            : [chats.find((item) => item.lastReply)?.ompSessionId];
        const replies = await Promise.all(candidates.map(async (ompSessionId) => {
            const chat = ompSessionId ? happyByOmpId.get(ompSessionId) : undefined;
            const reply = chat && index?.lastReply(chat.ompSessionId, await this.finishedBy(chat, index));
            return chat && reply ? { ompSessionId: chat.ompSessionId, happySessionId: chat.happySessionId, ...reply } : null;
        }));
        const [newest] = replies.filter((reply) => reply !== null).sort((a, b) => b.endedAt - a.endedAt);
        if (recent && (!newest || newest.endedAt <= recent.endedAt)) return this.play(recent.event, transcript, recent.endedAt);
        if (!newest) return { transcript, say: 'There are no replies yet.', next: 'done' };
        const { ompSessionId, happySessionId, text, endedAt } = newest;
        const name = speakableTitle(chats.find((item) => item.ompSessionId === ompSessionId)?.title ?? '');
        const say = `${name}: ${await this.toSpeech(text)}`;
        return this.play({ id: randomUUID(), ompSessionId, kind: 'reply', happySessionId, name, say }, transcript, endedAt);
    }

    /** Says what the working chats are doing and what just finished, or how one chat is getting on. */
    async overview(transcript = '', target: Target | null = null): Promise<TurnResult> {
        const { chats, happyByOmpId, index } = await this.loadChats(Number.POSITIVE_INFINITY);
        const known = await Promise.all(chats
            .filter((chat) => !target || chat.ompSessionId === target.chatId)
            .map(async (chat) => {
                const file = index?.sessionFile(chat.ompSessionId) ?? null;
                const changedAt = file ? await stat(file).then((info) => info.mtimeMs, () => 0) : chat.lastActiveAt;
                return { chat, file, changedAt };
            }));
        const relevant = known
            .filter(({ chat, changedAt }) => target || chat.busy || this.now() - changedAt < OVERVIEW_WINDOW_MS)
            .sort((a, b) => b.changedAt - a.changedAt)
            .slice(0, OVERVIEW_CHATS);
        if (relevant.length === 0) {
            return { transcript, say: 'Nothing is running, and nothing finished in the last half hour.', next: 'done' };
        }
        const reports = await Promise.all(relevant.map(async ({ chat, file, changedAt }) => {
            const activity = file ? await readActivity(file).catch(() => null) : null;
            const quietMs = this.now() - changedAt;
            const happyChat = happyByOmpId.get(chat.ompSessionId);
            const question = happyChat ? await this.openQuestion(happyChat) : null;
            const working = chat.busy || (activity?.unfinished === true && quietMs < STALLED_AFTER_MS);
            const state = question ? `waiting for the user: ${describeQuestion(question)}`
                : working ? 'working now'
                    : `done, last active ${Math.max(Math.round(quietMs / 60_000), 0)} minutes ago`;
            return { name: speakableTitle(chat.title), state, steps: activity?.steps ?? chat.recentPrompts.map((prompt) => `User: ${prompt}`) };
        }));
        if (target) this.lastTarget = { ompSessionId: target.chatId, at: this.now() };
        const spoken = await this.condense(
            'Tell a developer wearing headphones what their AI coding chats are doing. You get each chat\'s name, its state and its latest steps, oldest first. '
            + 'One short sentence per chat: what it is doing now, or what it finished if it is done. Start with the ones that are working or waiting for an answer. '
            + 'Say only what the steps show. Use two or three words to name a chat. At most 25 words in total. No code, file paths, commands or lists.',
            reports.map(({ name, state, steps }) => `# ${name}\nState: ${state}\n${steps.join('\n')}`).join('\n\n'),
        );
        return { transcript, say: spoken ?? reports.map(({ name, state }) => `${name}: ${state}.`).join(' '), next: 'done' };
    }

    private play(event: VoiceEvent, transcript: string, endedAt = this.now()): TurnResult {
        this.markHeard(event.id);
        this.latest = { event, at: this.now(), endedAt };
        this.lastTarget = { ompSessionId: event.ompSessionId, at: this.now() };
        this.save();
        // Otherwise an answer to an earlier message sounds like the answer to the newest one.
        const note = event.kind === 'reply' && this.owes(event.happySessionId) ? ' It is still working on your newer message.' : '';
        return { transcript, say: event.say + note, next: 'done', happySessionId: event.happySessionId };
    }

    private async readReply(
        transcript: string,
        target: Target | null,
        happyByOmpId: Map<string, HappyChat>,
        index: ChatIndex | null,
        listen: (question: string) => TurnResult,
        done: (say: string, target?: Target) => TurnResult,
    ): Promise<TurnResult> {
        const targetHappyId = target ? happyByOmpId.get(target.chatId)?.happySessionId : undefined;
        const waiting = targetHappyId
            ? [this.unheard.get(targetHappyId)].filter((event) => event !== undefined)
            : this.events();
        if (waiting.length > 1) {
            return listen(`${waiting.length} replies: ${waiting.map((event) => event.name).join(', ')}. Which one?`);
        }
        const [event] = waiting;
        if (event) return this.play(event, transcript);
        if (!target) return await this.replayLast(transcript);
        const last = index?.chatsById([target.chatId], this.now())[0]?.lastReply;
        return done(last ? `${target.spokenName}: ${await this.toSpeech(last)}` : `${target.spokenName} has no reply yet.`, target);
    }

    private async execute(decision: Executable): Promise<string> {
        const chats = await this.deps.listChats();
        const find = (target: Target): HappyChat => {
            const chat = chats.find((item) => item.ompSessionId === target.chatId);
            if (!chat) throw new Error(`${target.spokenName} is not available on this computer.`);
            return chat;
        };
        switch (decision.action) {
            case 'send': {
                const chat = find(decision.target);
                await this.wake(chat);
                await this.deliver(chat, decision.target.spokenName, decision.message, {
                    delivery: decision.urgent ? 'steer' : 'followUp',
                    ...(decision.model ? { model: decision.model, modelScope: 'chat' as const } : {}),
                });
                this.lastTarget = { ompSessionId: chat.ompSessionId, at: this.now() };
                return chat.happySessionId;
            }
            case 'switch_model': {
                const chat = find(decision.target);
                await this.wake(chat);
                await this.deps.setModel(chat, decision.model, decision.makeDefault);
                this.lastTarget = { ompSessionId: chat.ompSessionId, at: this.now() };
                return chat.happySessionId;
            }
            case 'answer': {
                const chat = find(decision.target);
                await this.deps.answerQuestion(chat, decision.questionId, decision.answers);
                this.answered.add(decision.questionId);
                this.unheard.delete(chat.happySessionId);
                const awaited = this.awaited.filter((wait) => wait.happySessionId === chat.happySessionId).at(-1);
                if (awaited) awaited.questionId = decision.questionId;
                // The question can come from work that was typed. Its result is announced all the same.
                else this.expectReply(chat, decision.target.spokenName, '', this.now(), decision.questionId);
                this.lastTarget = { ompSessionId: chat.ompSessionId, at: this.now() };
                return chat.happySessionId;
            }
            case 'new_chat':
                return await this.startChat(decision.name ?? 'New chat', decision.message, {
                    directory: homedir(), agent: 'omp', ompModel: decision.model ?? undefined,
                });
            case 'fork': {
                const source = find(decision.target);
                const name = decision.name ?? undefined;
                return await this.startChat(name ?? `Fork of ${decision.target.spokenName}`, decision.message, {
                    directory: source.metadata.path,
                    agent: 'omp',
                    forkOmpSessionId: source.ompSessionId,
                    // Without a spoken model the fork keeps the one the source chat is using.
                    ompModel: decision.model ?? source.metadata.currentModelCode ?? undefined,
                    parentSessionId: source.happySessionId,
                    forkName: name,
                });
            }
        }
    }

    private async startChat(name: string, message: string, options: SpawnSessionOptions): Promise<string> {
        const result = await this.deps.spawn(options);
        if (result.type !== 'success') {
            throw new Error(result.type === 'error' ? result.errorMessage : 'The chat folder does not exist.');
        }
        const chat = await this.waitForChat(result.sessionId);
        this.lastTarget = { ompSessionId: chat.ompSessionId, at: this.now() };
        await this.deliver(chat, name, message, { delivery: 'followUp' });
        return chat.happySessionId;
    }

    /** A new process publishes its OMP session id a moment after it registers. */
    private async waitForChat(happySessionId: string): Promise<HappyChat> {
        for (let attempt = 0; attempt < 30; attempt += 1) {
            const chat = (await this.deps.listChats()).find((item) => item.happySessionId === happySessionId);
            if (chat) return chat;
            const { promise, resolve } = Promise.withResolvers<void>();
            setTimeout(resolve, 500);
            await promise;
        }
        throw new Error('The new chat did not start in time.');
    }

    private async wake(chat: HappyChat): Promise<void> {
        if (chat.active) return;
        const result = await this.deps.resume(chat.happySessionId);
        if (result.type !== 'success') {
            throw new Error(result.type === 'error' ? result.errorMessage : 'The chat could not be reopened.');
        }
    }

    private async deliver(chat: HappyChat, name: string, message: string, meta: MessageMeta): Promise<void> {
        if (!message) return;
        const sentAt = this.now();
        await this.deps.send(chat, message, { ...meta, sentAt });
        this.expectReply(chat, name, message, sentAt);
    }

    private async openQuestion(chat: HappyChat): Promise<PendingQuestion | null> {
        const question = await this.deps.pendingQuestion(chat);
        return question && !this.answered.has(question.id) ? question : null;
    }

    private expectReply(chat: HappyChat, name: string, message: string, sentAt: number, questionId: string | null = null): void {
        const { happySessionId, ompSessionId } = chat;
        this.awaited.push({ happySessionId, ompSessionId, name, message, sentAt, questionId });
        this.save();
        this.startPolling();
    }

    private startPolling(): void {
        this.pollTimer ??= setInterval(() => void this.collectReplies(), REPLY_POLL_MS).unref();
    }

    private owes(happySessionId: string): boolean {
        return this.awaited.some((wait) => wait.happySessionId === happySessionId);
    }

    /** Turns that ended by this time are complete. A working chat's newer ones are still being written. */
    private async finishedBy({ happySessionId, ompSessionId }: HappyChat, index: ChatIndex | null): Promise<number> {
        let working = this.deps.isBusy(happySessionId);
        const file = working || this.tracked.has(happySessionId) ? null : index?.sessionFile(ompSessionId);
        if (file) working = await this.isUnfinished(file);
        return working ? this.finishedAt.get(happySessionId) ?? 0 : Number.MAX_SAFE_INTEGER;
    }

    private async isUnfinished(file: string): Promise<boolean> {
        try {
            const { mtimeMs } = await stat(file);
            return this.now() - mtimeMs < STALLED_AFTER_MS && (await readActivity(file)).unfinished;
        } catch {
            return false;
        }
    }

    private save(): void {
        const finishedAt = Object.fromEntries([...this.finishedAt].filter(([, at]) => this.now() - at < REPLY_GIVE_UP_MS));
        this.deps.saveReplies?.({ awaited: this.awaited, unheard: this.events(), latest: this.latest, finishedAt });
    }

    /** Looks for finished replies and blocking questions in the chats that owe one. */
    async collectReplies(): Promise<void> {
        try {
            const index = await this.deps.index();
            const chats = await this.deps.listChats();
            for (const happySessionId of new Set(this.awaited.map((wait) => wait.happySessionId))) {
                const chat = chats.find((item) => item.happySessionId === happySessionId);
                const isCurrent = (wait: AwaitedReply): boolean => chat !== undefined && this.now() - wait.sentAt <= REPLY_GIVE_UP_MS;
                this.dropAwaited(happySessionId, (wait) => !isCurrent(wait));
                if (!chat || !this.owes(happySessionId)) {
                    this.questions.delete(happySessionId);
                    continue;
                }
                const question = await this.openQuestion(chat);
                const finishedBy = await this.finishedBy(chat, index);
                if (question) this.questions.set(happySessionId, describeQuestion(question));
                else this.questions.delete(happySessionId);
                const waits = this.awaited.filter((wait) => wait.happySessionId === happySessionId).reverse();
                const [newest] = waits;
                if (question && newest && !waits.some((wait) => wait.questionId === question.id)) {
                    newest.questionId = question.id;
                    this.publish(newest, 'question', `${newest.name}${question.isPassword ? '' : ' asks'}: ${describeQuestion(question)}`);
                }
                for (const wait of waits) {
                    const reply = index?.replyTo(chat.ompSessionId, wait.message, wait.sentAt, finishedBy);
                    if (!reply) continue;
                    // Older messages were answered in the same run or stopped before they got an answer.
                    this.dropAwaited(happySessionId, (item) => item.sentAt <= wait.sentAt);
                    this.publish(wait, 'reply', `${wait.name}: ${await this.toSpeech(reply.text)}`, reply.endedAt);
                    break;
                }
            }
        } catch (error) {
            logger.debug('[voice] Could not check for replies', error);
        } finally {
            if (this.awaited.length === 0) this.close();
        }
    }

    private dropAwaited(happySessionId: string, done: (wait: AwaitedReply) => boolean): void {
        this.awaited = this.awaited.filter((wait) => wait.happySessionId !== happySessionId || !done(wait));
    }

    private publish(wait: AwaitedReply, kind: VoiceEvent['kind'], say: string, endedAt = this.now()): void {
        const { happySessionId, ompSessionId, name } = wait;
        const event: VoiceEvent = { id: randomUUID(), ompSessionId, kind, happySessionId, name, say };
        this.unheard.set(wait.happySessionId, event);
        this.latest = { event, at: this.now(), endedAt };
        this.save();
        for (const listener of this.listeners) listener();
    }

    private async toSpeech(reply: string): Promise<string> {
        const plain = reply.replace(/```[\s\S]*?```/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`#>|]+/g, '').replace(/\s+/g, ' ').trim();
        if (plain.length > 0 && plain.length <= SHORT_REPLY_CHARS) return plain;
        const spoken = await this.condense(
            'Shorten an AI coding assistant\'s reply to the one thing a busy listener needs to hear: a single short sentence of at most 14 words. When the listener must decide or do something, say only that. Leave out steps, reasons, tests, side notes and anything that can wait, even when the reply stresses it. Say what the reply says and add nothing. No code, file paths, links or lists.',
            reply.slice(0, 12_000),
        );
        return spoken ?? `${plain.slice(0, SHORT_REPLY_CHARS)}. The rest is in the chat.`;
    }

    /** Null when the model did not answer. */
    private async condense(system: string, user: string): Promise<string | null> {
        try {
            const raw = await this.deps.runToolCall({
                model: SPOKEN_REPLY_MODEL,
                system,
                user,
                toolName: 'speak',
                toolDescription: 'Records the spoken version.',
                inputSchema: {
                    type: 'object', additionalProperties: false, required: ['spoken'], properties: { spoken: { type: 'string' } },
                },
            });
            return spokenReplySchema.parse(raw).spoken;
        } catch (error) {
            logger.debug('[voice] Could not write a spoken version', error);
            return null;
        }
    }

    private currentChatId(chats: RouterChat[]): string | null {
        const latest = chats[0];
        if (this.lastTarget && (!latest || this.lastTarget.at > latest.lastActiveAt)) return this.lastTarget.ompSessionId;
        return latest?.ompSessionId ?? null;
    }

    private async loadChats(limit = CANDIDATE_LIMIT): Promise<{ chats: RouterChat[]; happyByOmpId: Map<string, HappyChat>; index: ChatIndex | null }> {
        const [happyChats, index] = await Promise.all([this.deps.listChats(), this.deps.index()]);
        const happyByOmpId = new Map(happyChats.map((chat) => [chat.ompSessionId, chat]));
        const ompIdByHappyId = new Map(happyChats.map((chat) => [chat.happySessionId, chat.ompSessionId]));
        const summaries = index?.chatsById([...happyByOmpId.keys()], this.now()) ?? [];
        // A chat started by voice is indexed after its first reply. Until then it is described from its metadata.
        const latest = this.lastTarget && !index?.has(this.lastTarget.ompSessionId)
            ? happyByOmpId.get(this.lastTarget.ompSessionId)
            : undefined;
        if (latest && this.lastTarget) {
            summaries.push({
                ompSessionId: latest.ompSessionId,
                title: latest.metadata.summary?.text ?? 'New chat',
                lastActiveAt: this.lastTarget.at,
                recentPrompts: this.awaited.filter((wait) => wait.happySessionId === latest.happySessionId).map((wait) => wait.message),
                lastReply: '',
            });
        }
        const chats = summaries
            .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
            .slice(0, limit)
            .map((summary): RouterChat => {
                const chat = happyByOmpId.get(summary.ompSessionId);
                return {
                    ...summary,
                    busy: chat !== undefined && this.deps.isBusy(chat.happySessionId),
                    replyWaiting: chat !== undefined && this.unheard.has(chat.happySessionId),
                    question: chat && this.questions.get(chat.happySessionId),
                    forkedFromId: chat?.metadata.parentSessionId ? ompIdByHappyId.get(chat.metadata.parentSessionId) : undefined,
                };
            });
        return { chats, happyByOmpId, index };
    }
}

function describe(decision: RoutedAction, model: OmpModelOption | null, busy: boolean): string {
    const withModel = model ? ` with ${modelDisplayName(model)}` : '';
    switch (decision.action) {
        case 'send': {
            const wait = busy ? (decision.urgent ? ' Interrupting it.' : ' It is busy, so this waits its turn.') : '';
            return `${decision.target.spokenName}${withModel}, sending.${wait}`;
        }
        case 'new_chat':
            return `New chat${withModel}${decision.name ? `, ${decision.name}` : ''}.`;
        case 'fork':
            return `Forking ${decision.target.spokenName}${withModel}.${busy ? ' It is still working, so the fork misses the unfinished part.' : ''}`;
        case 'switch_model':
            return `${decision.target.spokenName}, switching to ${model ? modelDisplayName(model) : decision.model}${decision.makeDefault ? ' and making it your default' : ''}.`;
    }
}

function retarget(dialog: Dialog, target: Target): RoutedAction {
    const { decision } = dialog;
    if (decision && decision.action !== 'answer' && 'target' in decision) return { ...decision, target };
    return { action: 'send', target, message: messageOf(dialog), urgent: false, model: modelOf(dialog) };
}

function messageOf(dialog: Dialog): string {
    return dialog.decision && 'message' in dialog.decision ? dialog.decision.message : dialog.transcript;
}

function modelOf(dialog: Dialog): string | null {
    return dialog.decision && 'model' in dialog.decision ? dialog.decision.model : null;
}
