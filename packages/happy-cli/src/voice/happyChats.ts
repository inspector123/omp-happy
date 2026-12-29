import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { z } from 'zod';
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption';
import type { MessageMeta, Metadata } from '@/api/types';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';

const REQUEST_TIMEOUT_MS = 10_000;

export interface SessionKey {
    encryptionKey: Uint8Array;
    encryptionVariant: 'legacy' | 'dataKey';
}

/** An OMP chat that has a Happy session this machine can write to. */
export interface HappyChat {
    happySessionId: string;
    ompSessionId: string;
    active: boolean;
    metadata: Metadata;
    /** Text of a question or permission request that blocks the chat, if any. */
    waitingFor: string | null;
    key: SessionKey;
}

const sessionListSchema = z.object({
    sessions: z.array(z.object({
        id: z.string(),
        active: z.boolean(),
        metadata: z.string(),
        agentState: z.string().nullable(),
    })),
});

const requestsSchema = z.object({
    requests: z.record(z.string(), z.object({ tool: z.string().optional(), arguments: z.unknown().optional() })).nullish(),
});

const questionArgumentsSchema = z.object({
    questions: z.array(z.object({ question: z.string() })).min(1),
});

export class HappyChats {
    constructor(
        private readonly token: string,
        private readonly keyFor: (happySessionId: string) => SessionKey | undefined,
    ) {}

    async list(): Promise<HappyChat[]> {
        const response = await axios.get(`${configuration.serverUrl}/v1/sessions`, {
            headers: { Authorization: `Bearer ${this.token}` },
            timeout: REQUEST_TIMEOUT_MS,
        });
        return sessionListSchema.parse(response.data).sessions.flatMap((session) => {
            const key = this.keyFor(session.id);
            if (!key) return [];
            const metadata = this.decryptValue(key, session.metadata) as Metadata | null;
            if (!metadata?.ompSessionId) return [];
            return [{
                happySessionId: session.id,
                ompSessionId: metadata.ompSessionId,
                active: session.active,
                metadata,
                waitingFor: session.agentState ? describeRequest(this.decryptValue(key, session.agentState)) : null,
                key,
            }];
        });
    }

    /** Posts a user message the way the phone app does, so it shows up in the chat on every device. */
    async send(chat: Pick<HappyChat, 'happySessionId' | 'key'>, text: string, meta: MessageMeta): Promise<void> {
        const record = { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'voice', ...meta } };
        const content = encodeBase64(encrypt(chat.key.encryptionKey, chat.key.encryptionVariant, record));
        await axios.post(
            `${configuration.serverUrl}/v3/sessions/${encodeURIComponent(chat.happySessionId)}/messages`,
            { messages: [{ localId: randomUUID(), content }] },
            { headers: { Authorization: `Bearer ${this.token}` }, timeout: REQUEST_TIMEOUT_MS },
        );
    }

    private decryptValue(key: SessionKey, value: string): unknown {
        try {
            return decrypt(key.encryptionKey, key.encryptionVariant, decodeBase64(value));
        } catch (error) {
            logger.debug('[voice] Could not decrypt session data', error);
            return null;
        }
    }
}

function describeRequest(agentState: unknown): string | null {
    const parsed = requestsSchema.safeParse(agentState);
    const request = parsed.success ? Object.values(parsed.data.requests ?? {})[0] : undefined;
    if (!request) return null;
    const question = questionArgumentsSchema.safeParse(request.arguments);
    return question.success ? question.data.questions[0].question : `Permission to use ${request.tool ?? 'a tool'}`;
}
