import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { z } from 'zod';
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption';
import type { MessageMeta, Metadata } from '@/api/types';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { findPendingQuestion, type PendingQuestion } from './questions';

const REQUEST_TIMEOUT_MS = 10_000;
const NEWEST_SEQ = 2_147_483_647;
/** A question blocks its chat, so few messages can follow it. */
const QUESTION_SEARCH_MESSAGES = 60;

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
    key: SessionKey;
}

const sessionListSchema = z.object({
    sessions: z.array(z.object({
        id: z.string(),
        active: z.boolean(),
        metadata: z.string(),
    })),
});

const messagesSchema = z.object({
    messages: z.array(z.object({ seq: z.number(), content: z.object({ c: z.string() }) })),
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

    /** The question or password prompt that blocks the chat right now, if any. OMP questions exist only as chat messages. */
    async pendingQuestion(chat: Pick<HappyChat, 'happySessionId' | 'key' | 'active'>): Promise<PendingQuestion | null> {
        if (!chat.active) return null;
        const response = await axios.get(`${configuration.serverUrl}/v3/sessions/${encodeURIComponent(chat.happySessionId)}/messages`, {
            params: { before_seq: NEWEST_SEQ, limit: QUESTION_SEARCH_MESSAGES },
            headers: { Authorization: `Bearer ${this.token}` },
            timeout: REQUEST_TIMEOUT_MS,
        });
        const messages = messagesSchema.parse(response.data).messages.sort((a, b) => a.seq - b.seq);
        return findPendingQuestion(messages.map(({ content }) => this.decryptValue(chat.key, content.c)));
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
