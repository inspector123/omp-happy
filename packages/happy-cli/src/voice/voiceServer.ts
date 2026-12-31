import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { logger } from '@/ui/logger';
import type { Speaker } from './speech';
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
    /**
     * The answer's body is the speech, as 24 kHz mono 16-bit PCM. With `stream`
     * it comes in frames while it is made: a length (uint32, big endian) and a
     * sealed message each. Phones and computers are updated separately, so a
     * phone without `stream` still gets one answer.
     */
    z.object({ type: z.literal('speak'), text: z.string().min(1).max(MAX_SPEECH_CHARS), voice: z.string(), stream: z.boolean().default(false) }),
]);

const envelopeSchema = z.looseObject({ id: z.string(), sentAt: z.number() });

export interface VoiceServerOptions {
    key: Buffer;
    port: number;
    service: VoiceService;
    transcribe: (audio: Buffer, keywords: string[]) => Promise<string>;
    canTranscribe: () => boolean;
    speak: Speaker['speak'];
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
            if (answer.stream) {
                await writeFrames(options.key, id, response, answer.stream);
                return;
            }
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
    /** Sends the body piece by piece instead. */
    stream?: PieceStream;
}

type PieceStream = (send: (piece: Buffer) => void, signal: AbortSignal) => Promise<void>;

/** The frames are numbered, so none can be dropped or reordered on the way. The last one says so, or what went wrong. */
async function writeFrames(key: Buffer, id: string, response: ServerResponse, stream: PieceStream): Promise<void> {
    const stopped = new AbortController();
    let index = 0;
    const write = (fields: Record<string, unknown>, piece?: Buffer): void => {
        if (stopped.signal.aborted) return;
        const sealed = seal(key, 'response', { id, index, ...fields }, piece);
        index += 1;
        const length = Buffer.alloc(4);
        length.writeUInt32BE(sealed.length);
        response.write(Buffer.concat([length, sealed]));
    };
    response.on('close', () => stopped.abort());
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Voice-Frames': '1' });
    try {
        await stream((piece) => write({}, piece), stopped.signal);
        write({ last: true });
    } catch (error) {
        logger.debug('[voice] Speech failed', error);
        write({ failed: error instanceof Error ? error.message : String(error) });
    }
    response.end();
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
            const { text, voice } = request;
            const speak = async (send: (piece: Buffer) => void, signal?: AbortSignal): Promise<void> => {
                const startedAt = Date.now();
                let firstMs = 0;
                await options.speak(text, voice, (piece) => {
                    firstMs ||= Date.now() - startedAt;
                    send(piece);
                }, signal);
                logger.debug(`[voice] Speech: ${text.length} characters as ${voice}, first sound after ${firstMs} ms, done after ${Date.now() - startedAt} ms`);
            };
            if (request.stream) return { fields: {}, stream: speak };
            const pieces: Buffer[] = [];
            await speak((piece) => pieces.push(piece));
            return { fields: {}, body: Buffer.concat(pieces) };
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
