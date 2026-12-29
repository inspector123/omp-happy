import { createServer, type IncomingMessage, type Server } from 'node:http';
import { z } from 'zod';
import { logger } from '@/ui/logger';
import { open, ReplayGuard, seal } from './voiceChannel';
import type { VoiceService } from './voiceService';

const MAX_REQUEST_BYTES = 3 * 1024 * 1024;
const EVENT_WAIT_MS = 25_000;

const requestSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('hello') }),
    /** The body is a WAV recording, unless `text` is given. */
    z.object({ type: z.literal('turn'), text: z.string().optional(), answering: z.string().optional() }),
    z.object({ type: z.literal('commit'), dialogId: z.string() }),
    z.object({ type: z.literal('events'), known: z.array(z.string()) }),
    z.object({ type: z.literal('heard'), eventId: z.string() }),
]);

const envelopeSchema = z.looseObject({ id: z.string(), sentAt: z.number() });

export interface VoiceServerOptions {
    key: Buffer;
    port: number;
    service: VoiceService;
    transcribe: (audio: Buffer, keywords: string[]) => Promise<string>;
    canTranscribe: () => boolean;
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
            const answer = await handle(options, header, body).catch((error: unknown) => {
                logger.debug('[voice] Request failed', error);
                return { failed: error instanceof Error ? error.message : String(error) };
            });
            response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            response.end(seal(options.key, 'response', { id, ...answer }));
        })();
    });
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.once('error', reject);
    server.listen(options.port, '0.0.0.0', resolve);
    await promise;
    logger.debug(`[voice] Listening on port ${options.port}`);
    return server;
}

async function handle(options: VoiceServerOptions, header: Record<string, unknown>, body: Buffer): Promise<Record<string, unknown>> {
    const { service } = options;
    const request = requestSchema.parse(header);
    switch (request.type) {
        case 'hello':
            return { ready: true, canTranscribe: options.canTranscribe() };
        case 'turn': {
            const startedAt = Date.now();
            const transcript = request.text ?? await options.transcribe(body, await service.keywords());
            const transcribedAt = Date.now();
            const result = await service.handleTranscript(transcript, request.answering);
            logger.debug(`[voice] Turn: transcribed in ${transcribedAt - startedAt} ms, routed in ${Date.now() - transcribedAt} ms, ${transcript.length} characters, answering=${request.answering !== undefined}, next=${result.next}`);
            return { ...result };
        }
        case 'commit': {
            const result = await service.commit(request.dialogId);
            logger.debug(`[voice] Commit: ${result.error ?? 'sent'}`);
            return { ...result };
        }
        case 'events':
            return { events: await service.waitForEvents(request.known, EVENT_WAIT_MS) };
        case 'heard':
            service.markHeard(request.eventId);
            return { ok: true };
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
