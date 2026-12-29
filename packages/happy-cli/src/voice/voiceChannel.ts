import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';

/**
 * Encrypted messages between the phone and the voice server.
 *
 * Wire format: nonce (12) | ciphertext | GCM tag (16), AES-256-GCM.
 * Plaintext: header length (uint32, big endian) | JSON header | binary body.
 * The direction is authenticated, so a request cannot be played back as a
 * response. `HeadsetVoiceChannel.kt` in the phone app is the other end.
 */
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

export type Direction = 'request' | 'response';

export interface ChannelMessage {
    header: Record<string, unknown>;
    body: Buffer;
}

export function seal(key: Buffer, direction: Direction, header: Record<string, unknown>, body: Buffer = Buffer.alloc(0)): Buffer {
    const json = Buffer.from(JSON.stringify(header));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(direction));
    return Buffer.concat([nonce, cipher.update(length), cipher.update(json), cipher.update(body), cipher.final(), cipher.getAuthTag()]);
}

/** Throws when the message was not sealed with this key for this direction. */
export function open(key: Buffer, direction: Direction, sealed: Buffer): ChannelMessage {
    if (sealed.length < NONCE_BYTES + TAG_BYTES + 4) throw new Error('Message is too short');
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, NONCE_BYTES));
    decipher.setAAD(Buffer.from(direction));
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    const plain = Buffer.concat([
        decipher.update(sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES)),
        decipher.final(),
    ]);
    const end = 4 + plain.readUInt32BE(0);
    return {
        header: z.record(z.string(), z.unknown()).parse(JSON.parse(plain.subarray(4, end).toString('utf8'))),
        body: plain.subarray(end),
    };
}

/** Rejects requests that are old or were already received. */
export class ReplayGuard {
    private readonly seen = new Map<string, number>();

    accept(id: string, sentAt: number, now: number = Date.now()): boolean {
        if (Math.abs(now - sentAt) > MAX_CLOCK_SKEW_MS || this.seen.has(id)) return false;
        for (const [oldId, at] of this.seen) {
            if (now - at > 2 * MAX_CLOCK_SKEW_MS) this.seen.delete(oldId);
        }
        this.seen.set(id, now);
        return true;
    }
}
