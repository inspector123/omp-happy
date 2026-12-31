import { z } from 'zod';
import type { ChatSummary } from './chatIndex';
import type { RunToolCall, ToolCallRequest } from './ompGateway';

export const ROUTER_MODEL = process.env.HAPPY_VOICE_ROUTER_MODEL ?? 'anthropic/claude-opus-5-5';
export const CANDIDATE_LIMIT = 10;
const SEARCH_LIMIT = 5;
/** A message with no subject of its own continues the current chat only this long after its last activity. */
const CONTINUE_WINDOW_MS = 2 * 60 * 60_000;
/**
 * Within this time of the current chat's last activity, a message that may or
 * may not follow it stays there. In 30 days of typed prompts, 563 of 675 sent
 * within 10 minutes of the previous one went to the same chat.
 */
const STAY_WINDOW_MS = 10 * 60_000;
/** Other chats only need enough text to recognize their subject. */
const OTHER_PROMPT_CHARS = 200;
const OTHER_REPLY_CHARS = 200;

const ACTIONS = ['message', 'new_chat', 'fork', 'go_to_chat', 'switch_model', 'read_reply', 'replay_last', 'overview', 'list_chats', 'cancel'] as const;

export interface RouterChat extends ChatSummary {
    /** The chat is working on something right now. */
    busy?: boolean;
    /** A finished reply to a voice message has not been heard yet. */
    replyWaiting?: boolean;
    /** What the chat has asked the user and is waiting to hear. */
    question?: string;
    /** OMP session id of the chat this one was forked from. */
    forkedFromId?: string;
}

export interface RouterInput {
    transcript: string;
    /** Most recently active first. */
    chats: RouterChat[];
    /** Chat the last voice message or the open screen belongs to. */
    currentChatId: string | null;
    now: number;
    /** Finds older chats when the user refers to one that is not in `chats`. */
    search?: (keywords: string, limit: number) => RouterChat[];
}

export interface Target {
    chatId: string;
    title: string;
    /** Short name to say aloud. */
    spokenName: string;
}

export type RouterDecision =
    | { action: 'send'; target: Target; message: string; urgent: boolean; model: string | null }
    | { action: 'new_chat'; message: string; model: string | null; name: string | null }
    | { action: 'fork'; target: Target; message: string; model: string | null; name: string | null }
    | { action: 'go_to_chat'; target: Target }
    | { action: 'switch_model'; target: Target; model: string; makeDefault: boolean }
    | { action: 'read_reply'; target: Target | null }
    | { action: 'replay_last' }
    /** Without a target it covers every chat that is working or finished recently. */
    | { action: 'overview'; target: Target | null }
    | { action: 'list_chats' }
    /** `offerNew` means starting a new chat is one of the answers. */
    | { action: 'ask'; question: string; options: Target[]; offerNew: boolean }
    | { action: 'cancel' };

const SYSTEM_PROMPT = `A developer wearing headphones spoke one message to a set of AI chats. Describe the message so it can be delivered to the right chat. The transcript may contain speech recognition errors.

Fill in the fields in order:
- subject: what the message is about, in a few words. Null when it has no subject of its own ("hello", "try again", "yes do it", "did that work?", "nice job").
- follows_current: "yes" when the message continues the CURRENT chat: an answer to the question it "asks the user", an answer or reaction to its last reply, a follow-up, a correction, a complaint about its work, the next step of its task, or another question on the same subject. "maybe" when it could be the next thing said in that chat but could also stand alone. "no" when it clearly starts a different subject, or there is no CURRENT chat.
- stands_alone: true when someone who has seen none of these chats could start on the message as it is, because it describes a whole task or question by itself ("make an app that...", "what is using the most disk space"). False when it leans on something said earlier ("it", "the button", "that doesn't work", a detail or answer without its context).
- fits: labels of the chats this message could continue, best first. A chat fits when the message is about the same specific subject: the same feature, bug, product, question or health issue. A chat that is waiting for an answer also fits when the message could answer its question. A new task that only shares the project, app, tools or computer with a chat does not fit it. Empty when none do.
- tie: true only when the first two chats in fits match equally well and nothing in the message separates them.
- question: when tie is true, one short spoken question that tells those chats apart by what is different about them. Never use the labels. Otherwise null.
- action:
  - message: anything to pass on to a chat. This is the usual case, including thanks and praise.
  - new_chat: the user explicitly asks for a new chat.
  - fork: the user asks to fork, branch or copy a chat.
  - go_to_chat: the user only wants to move to a chat and gives no work for it ("go back to the original", "open the BMW chat"). "The original" is the chat the CURRENT one was forked from.
  - switch_model: the user only asks to change the AI model. If they also give work to do, use message or fork and fill in model.
  - read_reply: the user asks to hear a chat's reply ("read it", "what did it say").
  - replay_last: the user asks to hear the last message or reply, or to hear it again, without naming a chat ("play last message", "say that again", "repeat that").
  - overview: the user asks for a report on what the chats, or one chat, are doing or have just done, and gives no work ("what are you working on", "give me an overview", "catch me up", "how far is the BMW chat").
  - list_chats: the user asks which chats are open.
  - cancel: the whole message only withdraws itself ("never mind", "forget it").
- named_chat: label of the chat the user points at in words ("in the metronome chat", "tell the BMW one"). Null when they point at none.
- routing_words: the exact part of the transcript that only says where to send it or which model to use ("in the metronome chat", "new chat", "fork this with Opus and"), copied character for character. Never include any of the work itself. Null when there is none.
- model: the AI model name as spoken, or null.
- make_default: true only if the user asks for that model to be their default.
- name: a title of at most six words based on the work, for a new chat or a fork. Null when there is no subject.
- spoken_name: two to five plain words to say aloud for the chat you put first (named_chat, else CURRENT when it follows, else the first of fits), different from how any other listed chat would be described. No emoji. Null when there is none.
- urgent: true only if the user says to interrupt the chat or tell it right now.
- search: two to five keywords when the user clearly refers to an earlier chat that is not listed. Otherwise null.`;

/** The model sometimes leaves a null field out. */
const optionalText = z.string().nullish().transform((value) => value ?? null);

const rawDecisionSchema = z.object({
    subject: optionalText,
    follows_current: z.enum(['yes', 'maybe', 'no']),
    stands_alone: z.boolean().default(false),
    fits: z.array(z.string()).default([]),
    tie: z.boolean().default(false),
    question: optionalText,
    action: z.enum(ACTIONS),
    named_chat: optionalText,
    routing_words: optionalText,
    model: optionalText,
    make_default: z.boolean().default(false),
    name: optionalText,
    spoken_name: optionalText,
    urgent: z.boolean().default(false),
    search: optionalText,
});

type RawDecision = z.infer<typeof rawDecisionSchema>;

const nullableString = { type: ['string', 'null'] };

function toolSchema(labels: string[]): Record<string, unknown> {
    const label = { type: 'string', enum: labels };
    return {
        type: 'object',
        additionalProperties: false,
        required: Object.keys(rawDecisionSchema.shape),
        properties: {
            subject: nullableString,
            follows_current: { type: 'string', enum: ['yes', 'maybe', 'no'] },
            stands_alone: { type: 'boolean' },
            fits: { type: 'array', items: labels.length > 0 ? label : { type: 'string' } },
            tie: { type: 'boolean' },
            question: nullableString,
            action: { type: 'string', enum: [...ACTIONS] },
            named_chat: labels.length > 0 ? { anyOf: [label, { type: 'null' }] } : { type: 'null' },
            routing_words: nullableString,
            model: nullableString,
            make_default: { type: 'boolean' },
            name: nullableString,
            spoken_name: nullableString,
            urgent: { type: 'boolean' },
            search: nullableString,
        },
    };
}

export async function routeTranscript(input: RouterInput, runToolCall: RunToolCall): Promise<RouterDecision> {
    const first = await decide(input, input.chats, runToolCall);
    if (!first.search || !input.search) {
        return toDecision(first, input, input.chats);
    }
    const known = new Set(input.chats.map((chat) => chat.ompSessionId));
    const found = input.search(first.search, SEARCH_LIMIT).filter((chat) => !known.has(chat.ompSessionId));
    if (found.length === 0) {
        return toDecision(first, input, input.chats);
    }
    const chats = [...input.chats, ...found];
    return toDecision(await decide(input, chats, runToolCall), input, chats);
}

async function decide(input: RouterInput, chats: RouterChat[], runToolCall: RunToolCall): Promise<RawDecision> {
    const request: ToolCallRequest = {
        model: ROUTER_MODEL,
        system: SYSTEM_PROMPT,
        user: buildPrompt(input, chats),
        toolName: 'route_message',
        toolDescription: 'Records where the spoken message goes.',
        inputSchema: toolSchema(chats.map((_, index) => labelFor(index))),
    };
    const first = rawDecisionSchema.safeParse(await runToolCall(request));
    return first.success ? first.data : rawDecisionSchema.parse(await runToolCall(request));
}

function labelFor(index: number): string {
    return `chat${index + 1}`;
}

export function buildPrompt(input: RouterInput, chats: RouterChat[]): string {
    const lines = chats.map((chat, index) => {
        const isCurrent = chat.ompSessionId === input.currentChatId;
        const forkedFrom = chat.forkedFromId ? chats.findIndex((other) => other.ompSessionId === chat.forkedFromId) : -1;
        const promptChars = isCurrent ? Number.POSITIVE_INFINITY : OTHER_PROMPT_CHARS;
        const reply = isCurrent ? chat.lastReply : chat.lastReply.slice(0, OTHER_REPLY_CHARS);
        const flags = [
            isCurrent ? 'CURRENT' : null,
            chat.busy ? 'working now' : null,
            chat.replyWaiting ? 'unheard reply' : null,
            chat.question ? 'waiting for an answer' : null,
            forkedFrom >= 0 ? `forked from ${labelFor(forkedFrom)}` : null,
        ].filter((flag) => flag !== null);
        return [
            `<${labelFor(index)}${flags.length > 0 ? ` (${flags.join(', ')})` : ''}>`,
            `title: ${chat.title}`,
            `last active: ${formatAge(input.now - chat.lastActiveAt)} ago`,
            ...chat.recentPrompts.map((prompt) => `user: ${prompt.slice(0, promptChars)}`),
            ...(reply ? [`last reply: ${reply}`] : []),
            ...(chat.question ? [`asks the user: ${chat.question}`] : []),
        ].join('\n');
    });
    return [
        lines.length > 0 ? `Chats, most recent first:\n\n${lines.join('\n\n')}` : 'There are no chats yet.',
        `Transcript:\n${input.transcript}`,
    ].join('\n\n');
}

function toDecision(raw: RawDecision, input: RouterInput, chats: RouterChat[]): RouterDecision {
    const byLabel = new Map(chats.map((chat, index) => [labelFor(index), chat]));
    const toTarget = (chat: RouterChat): Target => ({
        chatId: chat.ompSessionId,
        title: chat.title,
        spokenName: speakableTitle(chat.title),
    });
    const named = raw.named_chat ? byLabel.get(raw.named_chat) : undefined;
    const fits = raw.fits.flatMap((label) => byLabel.get(label) ?? []);
    const current = chats.find((chat) => chat.ompSessionId === input.currentChatId);
    const message = removeRoutingWords(input.transcript, raw.routing_words);
    const target = named ?? current ?? fits[0];
    // spoken_name describes one chat. Use it only when the code settles on that same chat.
    const described = named ?? (raw.follows_current === 'yes' ? current : undefined) ?? fits[0] ?? current;
    const withSpokenName = (chat: RouterChat): Target => (
        raw.spoken_name && chat === described ? { ...toTarget(chat), spokenName: raw.spoken_name } : toTarget(chat)
    );

    switch (raw.action) {
        case 'new_chat':
            return { action: 'new_chat', message, model: raw.model, name: raw.name };
        case 'fork':
            return target
                ? { action: 'fork', target: withSpokenName(target), message, model: raw.model, name: raw.name }
                : { action: 'ask', question: 'Which chat should I fork?', options: [], offerNew: false };
        case 'go_to_chat': {
            const destination = named ?? fits.find((chat) => chat !== current);
            return destination
                ? { action: 'go_to_chat', target: withSpokenName(destination) }
                : { action: 'ask', question: 'Which chat?', options: [], offerNew: false };
        }
        case 'switch_model':
            return target && raw.model
                ? { action: 'switch_model', target: withSpokenName(target), model: raw.model, makeDefault: raw.make_default }
                : { action: 'ask', question: 'Which model?', options: target ? [toTarget(target)] : [], offerNew: false };
        case 'replay_last':
            return named ? { action: 'read_reply', target: withSpokenName(named) } : { action: 'replay_last' };
        case 'overview':
            return { action: 'overview', target: named ? withSpokenName(named) : null };
        case 'read_reply':
            return { action: 'read_reply', target: named ? withSpokenName(named) : null };
        case 'list_chats':
            return { action: 'list_chats' };
        case 'cancel':
            return { action: 'cancel' };
        case 'message':
            break;
    }

    const send = (chat: RouterChat): RouterDecision => (
        { action: 'send', target: withSpokenName(chat), message, urgent: raw.urgent, model: raw.model }
    );
    if (named) return send(named);
    const idleMs = current ? input.now - current.lastActiveAt : Number.POSITIVE_INFINITY;
    const currentIsFresh = idleMs < CONTINUE_WINDOW_MS;
    const staysInCurrent = raw.follows_current === 'yes'
        ? currentIsFresh || (current !== undefined && fits.includes(current))
        : raw.follows_current === 'maybe' && idleMs < STAY_WINDOW_MS;
    if (current && staysInCurrent) return send(current);
    if (raw.tie && fits.length > 1) {
        return {
            action: 'ask',
            question: raw.question ?? 'Which chat is that for?',
            options: fits.slice(0, 3).map(toTarget),
            offerNew: false,
        };
    }
    if (fits.length > 0) return send(fits[0]);
    if (raw.subject && (raw.stands_alone || !currentIsFresh)) return { action: 'new_chat', message, model: raw.model, name: raw.name };
    if (current && currentIsFresh) return send(current);
    return current
        ? { action: 'ask', question: `Continue ${current.title}, or start a new chat?`, options: [toTarget(current)], offerNew: true }
        : { action: 'ask', question: 'Which chat is that for?', options: [], offerNew: true };
}

const ANSWER_PROMPT = `A developer wearing headphones spoke a message, and the system said out loud what it was about to do or asked a question. Now the developer has answered. Decide what the answer means.

Outcomes:
- accept: go ahead ("yes", "send it").
- cancel: drop the message ("no", "stop", "never mind") without naming another place for it.
- chat: the original message belongs to one of the listed chats instead, or the answer picks one. Set chat to its label.
- new_chat: the original message should start a new chat.
- replace: the developer says the message again in other words, supplies something the system asked for, or gives a different instruction instead.
- unrelated: background noise, a filler ("thank you", "um", "you"), talk with someone else, or anything that does not respond to the system. When in doubt between this and replace, choose this.

spoken_name: for chat, two to five plain words to say aloud for that chat. No emoji. Otherwise null.`;

const answerSchema = z.object({
    outcome: z.enum(['accept', 'cancel', 'chat', 'new_chat', 'replace', 'unrelated']),
    chat: optionalText,
    spoken_name: optionalText,
});

export type AnswerDecision =
    | { outcome: 'accept' | 'cancel' | 'new_chat' | 'replace' | 'unrelated' }
    | { outcome: 'chat'; target: Target };

/** Interprets what the user says right after a confirmation or a question. */
export async function resolveAnswer(
    input: { original: string; said: string; answer: string; chats: RouterChat[]; currentChatId: string | null; now: number },
    runToolCall: RunToolCall,
): Promise<AnswerDecision> {
    const labels = input.chats.map((_, index) => labelFor(index));
    const raw = answerSchema.parse(await runToolCall({
        model: ROUTER_MODEL,
        system: ANSWER_PROMPT,
        user: [
            buildPrompt({ transcript: input.original, chats: input.chats, currentChatId: input.currentChatId, now: input.now }, input.chats),
            `The system said:\n${input.said}`,
            `The developer answered:\n${input.answer}`,
        ].join('\n\n'),
        toolName: 'resolve_answer',
        toolDescription: 'Records what the answer means.',
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: Object.keys(answerSchema.shape),
            properties: {
                outcome: { type: 'string', enum: answerSchema.shape.outcome.options },
                chat: labels.length > 0 ? { anyOf: [{ type: 'string', enum: labels }, { type: 'null' }] } : { type: 'null' },
                spoken_name: nullableString,
            },
        },
    }));
    if (raw.outcome !== 'chat') return { outcome: raw.outcome };
    const chat = input.chats[labels.indexOf(raw.chat ?? '')];
    if (!chat) return { outcome: 'unrelated' };
    return {
        outcome: 'chat',
        target: { chatId: chat.ompSessionId, title: chat.title, spokenName: raw.spoken_name ?? speakableTitle(chat.title) },
    };
}

/**
 * Cuts the routing phrase out of the transcript. The model only points at the
 * phrase, so the rest of the message reaches the chat as it was spoken. A
 * phrase that is not in the transcript leaves the message whole.
 */
export function removeRoutingWords(transcript: string, routingWords: string | null): string {
    const text = transcript.trim();
    const phrase = routingWords?.trim();
    if (!phrase) return text;
    const start = text.toLowerCase().indexOf(phrase.toLowerCase());
    if (start < 0) return text;
    const before = text.slice(0, start).trimEnd();
    const after = text.slice(start + phrase.length).trimStart();
    if (before) return `${before} ${after}`.trim();
    // "Fork this with Opus | and try a darker layout": the joining word belongs to the routing phrase.
    return after.replace(/^[\s,.;:]*(?:(?:and|then)\b[\s,]*)*/i, '').trim();
}

/** Drops emoji, tags like "AG:" and the fork prefix, which sound wrong when read aloud. */
export function speakableTitle(title: string): string {
    const plain = title
        .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '')
        .trim()
        .replace(/^(?:[A-Z]{2,6}:\s*)?(?:Fork:\s*)?/, '')
        .trim();
    return plain || 'untitled chat';
}

function formatAge(ms: number): string {
    const minutes = Math.max(0, Math.round(ms / 60_000));
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}
