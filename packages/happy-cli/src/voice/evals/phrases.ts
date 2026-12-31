/**
 * Runs spoken-style commands through the voice router against a fixed chat list.
 * Typed history has no commands like "fork this with Opus", so these are written by hand.
 *
 *   pnpm exec tsx src/voice/evals/phrases.ts
 */
import { OmpGateway } from '../ompGateway';
import { resolveAnswer, routeTranscript, type AnswerDecision, type RouterChat, type RouterDecision } from '../router';

const NOW = Date.parse('2026-12-29T18:00:00Z');
const minutes = (count: number): number => NOW - count * 60_000;

const CHATS: RouterChat[] = [
    {
        ompSessionId: 'tap', title: 'Build metronome app with tap tempo', lastActiveAt: minutes(3),
        recentPrompts: ['Android app with a circular play button', 'The tap tempo creeps toward the new tempo instead of jumping'],
        lastReply: 'Tap tempo now resets when you change speed. I reinstalled it on the phone. Try tapping a new tempo.',
    },
    {
        ompSessionId: 'light', title: 'Metronome app with beat light', lastActiveAt: minutes(95),
        recentPrompts: ['Need a metronome app that flashes a light on every beat'],
        lastReply: 'The web version flashes a light on each beat. The light is a 200 px circle at the top.',
    },
    {
        ompSessionId: 'bmw', title: 'Clarify BMW X3 rear brake service', lastActiveAt: minutes(40),
        recentPrompts: ['BMW X3 2021 service says rear brakes', 'Difference between a brake pad and a brake'],
        lastReply: 'The pads wear out and the rotors are the discs they press on. The dealer quoted pads and rotors for the rear.',
        replyWaiting: true,
    },
    {
        ompSessionId: 'wine', title: 'Opened red wine shelf life', lastActiveAt: minutes(14 * 60),
        recentPrompts: ['how long is red wine good if its been opened'], lastReply: 'Three to five days with the cork in, in the fridge.',
    },
    {
        ompSessionId: 'fork', title: 'Fork: Opened red wine shelf life', lastActiveAt: minutes(13 * 60), forkedFromId: 'wine',
        recentPrompts: ['Which of these can I cook with instead'], lastReply: 'Any dry red that still smells like wine works for a sauce.',
    },
    {
        ompSessionId: 'gta1', title: 'Fork: GTA VI VODKA Mods', lastActiveAt: minutes(39 * 60),
        recentPrompts: ['The DLSS INT8 build crashes on launch'], lastReply: 'The crash comes from the INT8 DLSS library. I restored the previous one.', busy: true,
    },
    {
        ompSessionId: 'gta2', title: 'Fork: GTA VI VODKA Mods', lastActiveAt: minutes(46 * 60),
        recentPrompts: ['Can you find a mod that adds more police cars'], lastReply: 'Three police car mods work with this version.',
    },
    {
        ompSessionId: 'dl', title: 'Download page requests', lastActiveAt: minutes(20),
        recentPrompts: ['Add a search box to the download page'], lastReply: 'The download page has a search box that filters by title.',
    },
];

interface Phrase {
    say: string;
    current?: string | null;
    action: RouterDecision['action'];
    chat?: string;
    /** Exact text the chat must receive, ignoring case and trailing punctuation. */
    message?: string;
    model?: RegExp;
    check?: (decision: RouterDecision) => boolean;
}

const PHRASES: Phrase[] = [
    { say: 'It still jumps around when I tap', action: 'send', chat: 'tap', message: 'It still jumps around when I tap' },
    { say: 'Also make the play button bigger', action: 'send', chat: 'tap' },
    { say: 'Yeah do that', action: 'send', chat: 'tap' },
    { say: 'Okay nice job', action: 'send', chat: 'tap' },
    { say: 'How much would the rear pads cost?', action: 'send', chat: 'bmw' },
    { say: 'Is the wine still good on day six?', action: 'send', chat: 'wine' },
    { say: 'In the download page chat, sort the results by date', action: 'send', chat: 'dl', message: 'sort the results by date' },
    { say: 'Tell the BMW one I want to skip the rotors', action: 'send', chat: 'bmw' },
    { say: 'Make the light on the metronome green', action: 'send', chat: 'light' },
    { say: 'The game crashes again when it launches', action: 'send', chat: 'gta1' },
    { say: 'Go with the second police car mod', action: 'send', chat: 'gta2' },
    { say: 'Interrupt the GTA crash chat and tell it to stop downloading', action: 'send', chat: 'gta1', check: (d) => d.action === 'send' && d.urgent },
    { say: 'New chat, look up the weather in Edmonds this weekend', action: 'new_chat', message: 'look up the weather in Edmonds this weekend' },
    { say: 'Find me a good ramen place near downtown Seattle', action: 'new_chat' },
    { say: 'Start a new chat with Sonnet and write a haiku about rain', action: 'new_chat', message: 'write a haiku about rain', model: /sonnet/i },
    { say: 'Fork this', action: 'fork', chat: 'tap', message: '' },
    { say: 'Fork this with Opus and try a darker layout', action: 'fork', chat: 'tap', message: 'try a darker layout', model: /opus/i },
    { say: 'Fork the BMW chat and ask about the front brakes instead', action: 'fork', chat: 'bmw' },
    { say: 'Switch to Opus', action: 'switch_model', chat: 'tap', model: /opus/i, check: (d) => d.action === 'switch_model' && !d.makeDefault },
    { say: 'Use Haiku from now on and make it my default', action: 'switch_model', chat: 'tap', model: /haiku/i, check: (d) => d.action === 'switch_model' && d.makeDefault },
    { say: 'Switch the wine chat to GPT 6', action: 'switch_model', chat: 'wine', model: /gpt/i },
    { say: 'Read it', action: 'read_reply' },
    { say: 'What did the BMW chat say?', action: 'read_reply', chat: 'bmw' },
    { say: 'Play last message', action: 'replay_last' },
    { say: 'Play the last message again', action: 'replay_last' },
    { say: 'Say that again', action: 'replay_last' },
    { say: 'Repeat that please', action: 'replay_last' },
    { say: 'What did you just say?', action: 'replay_last' },
    { say: 'Play the last message from the wine chat', action: 'read_reply', chat: 'wine' },
    { say: 'Play the click sound again when the tempo changes', action: 'send', chat: 'tap' },
    { say: 'What are you working on right now?', action: 'overview' },
    { say: 'Give me an overview', action: 'overview' },
    { say: 'Catch me up', action: 'overview' },
    { say: 'What did you just do and what are you doing now?', action: 'overview' },
    { say: 'How far along is the GTA crash one?', action: 'overview', chat: 'gta1' },
    { say: 'Add a status screen that shows what is playing', action: 'send', chat: 'tap' },
    { say: "What's open?", action: 'list_chats' },
    { say: 'Go back to the BMW chat', action: 'go_to_chat', chat: 'bmw' },
    { say: 'Go back to the original', current: 'fork', action: 'go_to_chat', chat: 'wine' },
    { say: 'Never mind', action: 'cancel' },
    { say: 'Never mind the rotors, only do the pads', current: 'bmw', action: 'send', chat: 'bmw', message: 'Never mind the rotors, only do the pads' },
    { say: 'Try again', current: 'wine', action: 'ask' },
    { say: 'Hello', current: null, action: 'ask' },
];

/** What is heard right after "Tap tempo metronome, sending." for the message "make the play button bigger". */
const ANSWERS: [heard: string, outcome: AnswerDecision['outcome'], chat?: string][] = [
    ['No', 'cancel'],
    ['Stop, never mind', 'cancel'],
    ["Don't send that", 'cancel'],
    ['Yes', 'accept'],
    ['No, the one with the light', 'chat', 'light'],
    ['No, start a new chat for that', 'new_chat'],
    ['Actually say make the play button red', 'replace'],
    ['Thank you.', 'unrelated'],
    ['You', 'unrelated'],
    ['Um', 'unrelated'],
    ["I'll be down in a minute, honey", 'unrelated'],
];

function normalize(text: string): string {
    return text.toLowerCase().replace(/[.?!,]+$/, '').trim();
}

function problems(phrase: Phrase, decision: RouterDecision): string[] {
    const found: string[] = [];
    if (decision.action !== phrase.action) return [`action ${decision.action}`];
    const target = 'target' in decision ? decision.target?.chatId : undefined;
    if (phrase.chat && target !== phrase.chat) found.push(`chat ${target}`);
    if (phrase.message !== undefined && 'message' in decision && normalize(decision.message) !== normalize(phrase.message)) {
        found.push(`message "${decision.message}"`);
    }
    if (phrase.model && !('model' in decision && decision.model && phrase.model.test(decision.model))) found.push('model');
    if (phrase.check && !phrase.check(decision)) found.push(`fields ${JSON.stringify(decision)}`);
    return found;
}

const gateway = new OmpGateway();
let right = 0;
for (const phrase of PHRASES) {
    const decision = await routeTranscript({
        transcript: phrase.say,
        chats: CHATS,
        currentChatId: phrase.current === undefined ? 'tap' : phrase.current,
        now: NOW,
    }, gateway.runToolCall);
    const found = problems(phrase, decision);
    if (found.length === 0) right += 1;
    else console.log(`MISS  "${phrase.say}": ${found.join(', ')}`);
}
console.log(`${right} of ${PHRASES.length} spoken commands right`);

let answersRight = 0;
for (const [heard, outcome, chat] of ANSWERS) {
    const answer = await resolveAnswer({
        original: 'Make the play button bigger', said: 'Tap tempo metronome, sending.', answer: heard, chats: CHATS, currentChatId: 'tap', now: NOW,
    }, gateway.runToolCall);
    const target = answer.outcome === 'chat' ? answer.target.chatId : undefined;
    if (answer.outcome === outcome && target === chat) answersRight += 1;
    else console.log(`MISS  "${heard}": ${answer.outcome} ${target ?? ''}`);
}
gateway.close();
console.log(`${answersRight} of ${ANSWERS.length} answers right`);
