import { createServer, type IncomingMessage, type Server } from 'node:http';
import { z } from 'zod';
import { logger } from '@/ui/logger';
import { SPEECH_VOICES, type SpeechVoice } from './speech';
import { open, ReplayGuard, seal } from './voiceChannel';
import type { VoiceService } from './voiceService';

const MAX_REQUEST_BYTES = 3 * 1024 * 1024;
const EVENT_WAIT_MS = 25_000;
const MAX_SPEECH_CHARS = 1_500;

const requestSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('hello') }),
    /** The body is a WAV recording, unless `text` is given. */
    z.object({ type: z.literal('turn'), text: z.string().optional(), answering: z.string().optional() }),
    z.object({ type: z.literal('commit'), dialogId: z.string() }),
    /** The same as asking for it aloud, without the recording. */
    z.object({ type: z.literal('command'), command: z.enum(['replay', 'overview']) }),
    z.object({ type: z.literal('events'), known: z.array(z.string()) }),
    z.object({ type: z.literal('heard'), eventId: z.string() }),
    /** The answer's body is the speech, as 24 kHz mono 16-bit PCM. */
    z.object({ type: z.literal('speak'), text: z.string().min(1).max(MAX_SPEECH_CHARS), voice: z.enum(SPEECH_VOICES) }),
]);

const envelopeSchema = z.looseObject({ id: z.string(), sentAt: z.number() });

export interface VoiceServerOptions {
    key: Buffer;
    port: number;
    service: VoiceService;
    transcribe: (audio: Buffer, keywords: string[]) => Promise<string>;
    canTranscribe: () => boolean;
    speak: (text: string, voice: SpeechVoice) => Promise<Buffer>;
}

/**
 * HTTP endpoint for the phone's headset service. Every request and response is
 * sealed with the shared key, so a caller without it only gets a 403.
 */
export async function startVoiceServer(options: VoiceServerOptions): Promise<Server> {
    const guard = new ReplayGuard();
    const server = createServer((request, response) => {
        void (async () => {
            let id: string;
            let header: Record<string, unknown>;
            let body: Buffer;
            try {
                if (request.method !== 'POST') throw new Error('Not a POST');
                ({ header, body } = open(options.key, 'request', await readBody(request)));
                const envelope = envelopeSchema.parse(header);
                id = envelope.id;
                if (!guard.accept(id, envelope.sentAt)) throw new Error('Old or repeated request');
            } catch (error) {
                logger.debug(`[voice] Rejected a request: ${error instanceof Error ? error.message : String(error)}`);
                response.writeHead(403).end();
                return;
            }
            const answer = await handle(options, header, body).catch((error: unknown): Answer => {
                logger.debug('[voice] Request failed', error);
                return { fields: { failed: error instanceof Error ? error.message : String(error) } };
            });
            response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            response.end(seal(options.key, 'response', { id, ...answer.fields }, answer.body));
        })();
    });
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.once('error', reject);
    server.listen(options.port, '0.0.0.0', resolve);
    await promise;
    logger.debug(`[voice] Listening on port ${options.port}`);
    return server;
}

interface Answer {
    fields: Record<string, unknown>;
    body?: Buffer;
}

async function handle(options: VoiceServerOptions, header: Record<string, unknown>, body: Buffer): Promise<Answer> {
    const { service } = options;
    const request = requestSchema.parse(header);
    switch (request.type) {
        case 'hello':
            return { fields: { ready: true, canTranscribe: options.canTranscribe() } };
        case 'turn': {
            const startedAt = Date.now();
            const transcript = request.text ?? await options.transcribe(body, await service.keywords());
            const transcribedAt = Date.now();
            const result = await service.handleTranscript(transcript, request.answering);
            logger.debug(`[voice] Turn: transcribed in ${transcribedAt - startedAt} ms, routed in ${Date.now() - transcribedAt} ms, ${transcript.length} characters, answering=${request.answering !== undefined}, next=${result.next}`);
            return { fields: { ...result } };
        }
        case 'commit': {
            const result = await service.commit(request.dialogId);
            logger.debug(`[voice] Commit: ${result.error ?? 'sent'}`);
            return { fields: { ...result } };
        }
        case 'command': {
            const startedAt = Date.now();
            const result = request.command === 'replay' ? await service.replayLast() : await service.overview();
            logger.debug(`[voice] Command: ${request.command} in ${Date.now() - startedAt} ms`);
            return { fields: { ...result } };
        }
        case 'events':
            return { fields: { events: await service.waitForEvents(request.known, EVENT_WAIT_MS) } };
        case 'heard':
            service.markHeard(request.eventId);
            return { fields: { ok: true } };
        case 'speak': {
            const startedAt = Date.now();
            const speech = await options.speak(request.text, request.voice);
            logger.debug(`[voice] Speech: ${request.text.length} characters as ${request.voice} in ${Date.now() - startedAt} ms`);
            return { fields: {}, body: speech };
        }
    }
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) throw new Error('Request is too large');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}
