import { z } from 'zod';
import type { RunToolCall } from './ompGateway';

const ANSWER_MODEL = 'anthropic/claude-haiku-5-5';

export interface Question {
    id: string;
    question: string;
    options: string[];
    /** More than one option may be chosen. */
    multi: boolean;
}

/** A question from a chat that waits until it is answered. */
export interface PendingQuestion {
    id: string;
    /** Passwords are typed, never spoken. */
    isPassword: boolean;
    questions: Question[];
}

export type Answers = Record<string, string | string[]>;

const agentMessageSchema = z.object({
    role: z.literal('agent'),
    content: z.object({ type: z.literal('acp'), data: z.looseObject({ type: z.string(), callId: z.string().optional() }) }),
});

const backgroundSchema = z.object({
    details: z.object({ async: z.object({ state: z.literal('running'), jobId: z.string() }) }),
});

const askSchema = z.object({
    type: z.literal('permission-request'),
    permissionId: z.string(),
    toolName: z.literal('AskUserQuestion'),
    options: z.object({
        inputKind: z.string().optional(),
        questions: z.array(z.object({
            id: z.string().optional(),
            question: z.string(),
            options: z.array(z.object({ label: z.string() })).default([]),
            multiSelect: z.boolean().default(false),
        })).min(1),
    }),
});

/** Finds the question that still blocks a chat. Takes its latest messages, oldest first. */
export function findPendingQuestion(messages: readonly unknown[]): PendingQuestion | null {
    let pending: PendingQuestion | null = null;
    let jobId: string | null = null;
    for (const message of messages) {
        const data = agentMessageSchema.safeParse(message).data?.content.data;
        if (!data) continue;
        const ask = askSchema.safeParse(data).data;
        if (ask) {
            jobId = null;
            pending = {
                id: ask.permissionId,
                isPassword: ask.options.inputKind === 'password',
                questions: ask.options.questions.map(({ id, question, options, multiSelect }) => (
                    { id: id ?? question, question, options: options.map(({ label }) => label), multi: multiSelect }
                )),
            };
            continue;
        }
        if (!pending) continue;
        // An ask that runs inside a shell command has the id "<call>:cmd:<n>", and only the call gets a result.
        const isOwnResult = data.type === 'tool-result' && data.callId !== undefined
            && (pending.id === data.callId || pending.id.startsWith(`${data.callId}:`));
        // OMP moves a command that waits for a minute to the background. The question stays open until that job ends.
        const background = isOwnResult ? backgroundSchema.safeParse(data.output).data : undefined;
        if (background) {
            jobId = background.details.async.jobId;
            continue;
        }
        const isJobEnd = jobId !== null && (
            (data.type === 'omp-jobs' && JSON.stringify(data.jobs ?? []).includes(`"jobId":"${jobId}"`))
            || (data.type === 'tool-result' && JSON.stringify(data.output ?? '').includes(`### ${jobId} [`))
        );
        if (isOwnResult || isJobEnd || data.type === 'task_complete') pending = null;
    }
    return pending;
}

export function describeQuestion({ isPassword, questions }: PendingQuestion): string {
    if (isPassword) return 'It needs a password, which has to be typed on the phone or the computer.';
    return questions.map(({ question, options }) => {
        const labels = options.map((option) => option.replace(/[*_`]+/g, '').trim());
        const last = labels.pop();
        if (last === undefined) return question;
        return `${question} ${labels.length > 0 ? `${labels.join(', ')}, or ${last}` : last}.`;
    }).join(' ');
}

const interpretationSchema = z.object({
    is_answer: z.boolean(),
    answers: z.array(z.object({ id: z.string(), values: z.array(z.string()) })),
});

const PROMPT = `An AI coding chat asked a developer one or more questions and is waiting. The developer has now spoken, and the transcript may contain speech recognition errors. Work out what they answered.

- is_answer: true when the words answer any of the questions, including "the first one", "yes", or an answer that is not among the options. False when the words are a separate instruction, or ask to hear the question again.
- answers: one entry for each question that the words answer. Leave out questions they do not answer.
  - id: the id of the question.
  - values: the chosen option labels, copied character for character. When no option fits, one value with the developer's own words. More than one value only when the question allows several.`;

/** Null when the words are not an answer. Questions that were not answered are missing from the result. */
export async function interpretAnswer(questions: readonly Question[], transcript: string, runToolCall: RunToolCall): Promise<Answers | null> {
    const raw = interpretationSchema.parse(await runToolCall({
        model: ANSWER_MODEL,
        system: PROMPT,
        user: `Questions:\n${JSON.stringify(questions, null, 1)}\n\nTranscript:\n${transcript}`,
        toolName: 'record_answer',
        toolDescription: 'Records what the developer answered.',
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['is_answer', 'answers'],
            properties: {
                is_answer: { type: 'boolean' },
                answers: {
                    type: 'array',
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['id', 'values'],
                        properties: {
                            id: { type: 'string', enum: questions.map(({ id }) => id) },
                            values: { type: 'array', items: { type: 'string' } },
                        },
                    },
                },
            },
        },
    }));
    if (!raw.is_answer) return null;
    const answers: Answers = {};
    for (const { id, multi } of questions) {
        const values = raw.answers.find((answer) => answer.id === id)?.values ?? [];
        if (values.length > 0) answers[id] = multi ? values : values[0];
    }
    return Object.keys(answers).length > 0 ? answers : null;
}
