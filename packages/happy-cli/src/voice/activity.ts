import { open } from 'node:fs/promises';
import { z } from 'zod';

/** Session files hold images and grow past 10 MB, so only the end is read. */
const TAIL_BYTES = 2 * 1024 * 1024;
const MAX_STEPS = 16;
const STEP_CHARS = 300;

export interface Activity {
    /** What was asked, said and done most recently, oldest first. */
    steps: string[];
    /** The last entry leaves work open: a tool is running or a prompt has no answer yet. */
    unfinished: boolean;
}

const partSchema = z.looseObject({
    type: z.string(),
    text: z.string().optional(),
    name: z.string().optional(),
    arguments: z.looseObject({ i: z.string().optional() }).optional(),
});

const entrySchema = z.object({
    type: z.literal('message'),
    timestamp: z.string().optional(),
    message: z.object({
        role: z.enum(['user', 'assistant', 'toolResult']),
        stopReason: z.string().optional(),
        content: z.union([z.string(), z.array(partSchema)]),
    }),
});

export interface Answer {
    /** The messages it answers. */
    asked: string;
    text: string;
    endedAt: number;
}

type Entry = z.infer<typeof entrySchema>;

/** Reads what an OMP chat is doing from the end of its session file, which OMP writes during a run. */
export async function readActivity(file: string): Promise<Activity> {
    const steps: string[] = [];
    let unfinished = false;
    for (const { message: { role, stopReason, content } } of await readEntries(file)) {
        unfinished = role !== 'assistant' || stopReason === 'toolUse';
        if (role === 'toolResult') continue;
        const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
        for (const part of parts) {
            const text = part.type === 'text' ? part.text?.replace(/\s+/g, ' ').trim() : undefined;
            if (text) steps.push(`${role === 'user' ? 'User' : 'Chat said'}: ${text.slice(0, STEP_CHARS)}`);
            // Tool calls carry a short description of the step. The arguments themselves can hold secrets.
            if (part.type === 'toolCall' && 'arguments' in part && part.arguments?.i) steps.push(`Step: ${part.arguments.i.slice(0, STEP_CHARS)}`);
        }
    }
    return { steps: steps.slice(-MAX_STEPS), unfinished };
}

/**
 * The first finished answer after `message`, or null while there is none. Messages
 * wait in line while a chat works, so an answer can finish in the middle of a run.
 * `from` is the size of the file before the message was sent.
 */
export async function findAnswer(file: string, message: string, from: number): Promise<Answer | null> {
    const wanted = message.trim().slice(0, 80);
    return finishedAnswers(await readEntries(file, from)).find(({ asked }) => asked.includes(wanted)) ?? null;
}

/** The newest finished answer near the end of the file. */
export async function lastAnswer(file: string): Promise<Answer | null> {
    return finishedAnswers(await readEntries(file)).at(-1) ?? null;
}

function finishedAnswers(entries: Entry[]): Answer[] {
    const answers: Answer[] = [];
    let asked: string[] = [];
    for (const entry of entries) {
        const { role, stopReason } = entry.message;
        if (role === 'user') asked.push(textOf(entry).trim());
        if (role !== 'assistant' || (stopReason !== 'stop' && stopReason !== 'length')) continue;
        const text = textOf(entry).trim();
        if (!text) continue;
        answers.push({ asked: asked.join('\n'), text, endedAt: Date.parse(entry.timestamp ?? '') || 0 });
        asked = [];
    }
    return answers;
}

function textOf({ message: { content } }: Entry): string {
    return typeof content === 'string' ? content : content.map((part) => part.type === 'text' ? part.text ?? '' : '').join('\n');
}

/** The messages after byte `from`, or those near the end. */
async function readEntries(file: string, from?: number): Promise<Entry[]> {
    const handle = await open(file);
    try {
        const { size } = await handle.stat();
        const start = from === undefined ? Math.max(size - TAIL_BYTES, 0) : from > size ? 0 : from;
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - start), 0, size - start, start);
        // A line that was cut off at the start does not parse.
        return buffer.subarray(0, bytesRead).toString('utf8').split('\n')
            .flatMap((line) => entrySchema.safeParse(parseLine(line)).data ?? []);
    } finally {
        await handle.close();
    }
}

/** The last line can be half written while the chat is running. */
function parseLine(line: string): unknown {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}
