/**
 * Replays past OMP prompts through the voice router and compares its choice
 * with the chat the prompt was typed into.
 *
 *   pnpm exec tsx src/voice/evals/replay.ts [--days 30] [--until 0] [--continues 120] [--out <file.json>]
 *
 * --days and --until count back from now, so `--days 30 --until 10` covers the 20 days before the last 10.
 *
 * Each prompt sees only what existed when it was typed. The current chat is the
 * one the previous prompt went to. Every chat change is replayed; prompts that
 * stay in the same chat are sampled evenly. Prompts that were tests of OMP itself
 * (greetings, "reply with exactly", "generate 500 words") and prompts retyped
 * word for word into another chat are left out.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ChatIndex, threadIndexPath } from '../chatIndex';
import { OmpGateway } from '../ompGateway';
import { CANDIDATE_LIMIT, routeTranscript, type RouterDecision } from '../router';

const CONCURRENCY = 4;
const TEST_PROMPT = /^\W*((hi|hello|hey|blah|test|ok hi)\W*)+$|^\W*(reply with|say hello|generate \w+[ -]?words?|write \d+ words|(just )?(do |run )?sudo n true)/i;

type Kind = 'continue' | 'back' | 'new' | 'older';

interface PromptRow {
    id: string;
    title: string;
    seq: number;
    first_seq: number;
    started_at: number;
    user_text: string;
}

interface Case {
    kind: Kind;
    prompt: PromptRow;
    previousChatId: string | null;
}

interface Outcome {
    kind: Kind;
    text: string;
    expected: string;
    got: string;
    result: 'right' | 'asked' | 'wrong' | 'error';
    ms: number;
}

function argument(name: string, fallback: string): string {
    const index = process.argv.indexOf(`--${name}`);
    return index >= 0 ? process.argv[index + 1] ?? fallback : fallback;
}

function loadPrompts(days: number, until: number): PromptRow[] {
    const db = new DatabaseSync(threadIndexPath(), { readOnly: true });
    const rows = db.prepare(`
        SELECT s.id, s.title, t.seq, t.started_at, t.user_text,
            (SELECT MIN(f.seq) FROM turns f WHERE f.session_sid = s.sid AND f.origin = 'user') AS first_seq
        FROM turns t JOIN sessions s ON s.sid = t.session_sid
        WHERE t.origin = 'user' AND s.agent = '' AND s.missing = 0 AND t.started_at > ? AND t.started_at < ?
            AND t.started_at >= s.created_at
            AND NOT EXISTS (SELECT 1 FROM private_threads p WHERE p.id = s.id OR (s.root_id <> '' AND p.id = s.root_id))
        ORDER BY t.started_at
    `).all(Date.now() - days * 86_400_000, Date.now() - until * 86_400_000) as unknown as PromptRow[];
    db.close();
    return rows;
}

function buildCases(prompts: PromptRow[], index: ChatIndex, continues: number): Case[] {
    const uses = new Map<string, number>();
    for (const { user_text } of prompts) uses.set(user_text.trim(), (uses.get(user_text.trim()) ?? 0) + 1);
    const cases = prompts.map((prompt, position): Case => {
        const previousChatId = position > 0 ? prompts[position - 1].id : null;
        if (prompt.seq === prompt.first_seq) return { kind: 'new', prompt, previousChatId };
        if (prompt.id === previousChatId) return { kind: 'continue', prompt, previousChatId };
        const listed = index.recentChats({ limit: CANDIDATE_LIMIT, asOf: prompt.started_at })
            .some((chat) => chat.ompSessionId === prompt.id);
        return { kind: listed ? 'back' : 'older', prompt, previousChatId };
    }).filter(({ prompt }) => !TEST_PROMPT.test(prompt.user_text) && uses.get(prompt.user_text.trim()) === 1);
    const same = cases.filter((item) => item.kind === 'continue');
    const step = Math.max(1, same.length / continues);
    const sampled = new Set(Array.from({ length: Math.min(continues, same.length) }, (_, i) => same[Math.floor(i * step)]));
    return cases.filter((item) => item.kind !== 'continue' || sampled.has(item));
}

function grade(decision: RouterDecision, item: Case): Outcome['result'] {
    if (decision.action === 'ask') {
        const offered = item.kind === 'new'
            ? decision.offerNew
            : decision.options.some((option) => option.chatId === item.prompt.id);
        return offered ? 'asked' : 'wrong';
    }
    if (item.kind === 'new') return decision.action === 'new_chat' ? 'right' : 'wrong';
    if (decision.action === 'read_reply') return decision.target ? 'wrong' : 'asked';
    return 'target' in decision && decision.target?.chatId === item.prompt.id ? 'right' : 'wrong';
}

async function main(): Promise<void> {
    const index = await ChatIndex.open();
    if (!index) throw new Error(`No thread index at ${threadIndexPath()}`);
    const gateway = new OmpGateway();
    const prompts = loadPrompts(Number(argument('days', '30')), Number(argument('until', '0')));
    const cases = buildCases(prompts, index, Number(argument('continues', '120')));
    console.log(`${prompts.length} prompts, replaying ${cases.length}`);

    const outcomes: Outcome[] = [];
    const queue = [...cases];
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
        for (let item = queue.shift(); item; item = queue.shift()) {
            const { prompt, previousChatId, kind } = item;
            const asOf = prompt.started_at;
            const startedAt = Date.now();
            const base = { kind, text: prompt.user_text.slice(0, 240), expected: kind === 'new' ? 'new chat' : prompt.title };
            try {
                const decision = await routeTranscript({
                    transcript: prompt.user_text.slice(0, 1500),
                    chats: index.recentChats({ limit: CANDIDATE_LIMIT, asOf }),
                    currentChatId: previousChatId,
                    now: asOf,
                    search: (keywords, limit) => index.search(keywords, { limit, asOf }),
                }, gateway.runToolCall);
                const title = 'target' in decision && decision.target ? decision.target.title : '';
                const detail = decision.action === 'ask' ? decision.question : title;
                outcomes.push({ ...base, got: `${decision.action}: ${detail}`, result: grade(decision, item), ms: Date.now() - startedAt });
            } catch (error) {
                outcomes.push({ ...base, got: String(error).slice(0, 200), result: 'error', ms: Date.now() - startedAt });
            }
        }
    }));
    gateway.close();
    index.close();

    for (const kind of ['continue', 'back', 'older', 'new'] as const) {
        const group = outcomes.filter((outcome) => outcome.kind === kind);
        const count = (result: Outcome['result']): number => group.filter((outcome) => outcome.result === result).length;
        console.log(`${kind.padEnd(9)} ${String(group.length).padStart(4)}  right ${count('right')}  asked ${count('asked')}  wrong ${count('wrong')}  error ${count('error')}`);
    }
    const times = outcomes.map((outcome) => outcome.ms).sort((a, b) => a - b);
    console.log(`time per message: median ${times[Math.floor(times.length / 2)]} ms, 95th percentile ${times[Math.floor(times.length * 0.95)]} ms`);

    const out = argument('out', '');
    if (out) {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, JSON.stringify(outcomes, null, 2));
    }
}

await main();
