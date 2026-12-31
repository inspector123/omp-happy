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
    message: z.object({
        role: z.enum(['user', 'assistant', 'toolResult']),
        stopReason: z.string().optional(),
        content: z.union([z.string(), z.array(partSchema)]),
    }),
});

/** Reads what an OMP chat is doing from the end of its session file, which OMP writes during a run. */
export async function readActivity(file: string): Promise<Activity> {
    const handle = await open(file);
    let tail: string;
    try {
        const { size } = await handle.stat();
        const start = Math.max(size - TAIL_BYTES, 0);
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - start), 0, size - start, start);
        tail = buffer.subarray(0, bytesRead).toString('utf8');
        // The first line is usually cut off.
        if (start > 0) tail = tail.slice(tail.indexOf('\n') + 1);
    } finally {
        await handle.close();
    }
    const steps: string[] = [];
    let unfinished = false;
    for (const line of tail.split('\n')) {
        const entry = entrySchema.safeParse(parseLine(line)).data;
        if (!entry) continue;
        const { role, stopReason, content } = entry.message;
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

/** The last line can be half written while the chat is running. */
function parseLine(line: string): unknown {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}
