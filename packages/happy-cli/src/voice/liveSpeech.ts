import WebSocket from 'ws';
import { z } from 'zod';
import { letters, likeness } from './likeness';

/** Voices made from a description work only in GPT-Live, which is a conversation model that sends speech as fast as it is spoken. */
const LIVE_MODEL = 'gpt-live-1.1';
const LIVE_URL = 'wss://api.openai.com/v1/live/sessions';
/** 100 ms of 24 kHz mono 16-bit audio, the size GPT-Live sends too. */
const CHUNK_BYTES = 4800;
const CHUNK_MS = 100;
const LOUD_SAMPLE = 200;
/** The voice pauses for up to 600 ms between sentences, so the end also needs the full transcript. */
const END_QUIET_CHUNKS = 4;
const END_AFTER_TEXT_CHUNKS = 7;
const GIVE_UP_QUIET_CHUNKS = 20;
/** The first sound comes after about two seconds. Past this the phone's own voice is the better choice. */
const START_TIMEOUT_MS = 5_000;
/** Slower than any of the voices reads. */
const LETTERS_PER_SECOND = 7;
const MIN_PREFIX_LETTERS = 12;
const MIN_PREFIX_LIKENESS = 0.5;

const eventSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('session.started') }),
    z.object({ type: z.literal('session.output_audio.delta'), delta: z.string() }),
    z.object({ type: z.literal('session.output_transcript.delta'), delta: z.string() }),
    z.object({ type: z.literal('error'), error: z.object({ message: z.string() }) }),
]);

export interface LiveSpeechOptions {
    apiKey: string;
    text: string;
    voiceId: string;
    /** The description the voice was made from. OpenAI asks to repeat it, so the delivery matches. */
    style: string;
    /** 24 kHz mono 16-bit little-endian, as it is spoken. */
    onAudio: (pcm: Buffer) => void;
    signal?: AbortSignal;
    url?: string;
}

/** Reads a text aloud with a described voice. Rejects as soon as the voice says something else. */
export async function speakLive({ apiKey, text, voiceId, style, onAudio, signal, url = LIVE_URL }: LiveSpeechOptions): Promise<void> {
    signal?.throwIfAborted();
    const target = letters(text);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` }, handshakeTimeout: START_TIMEOUT_MS });
    const timeOut = (): void => reject(new Error('OpenAI speech timed out'));
    let timer = setTimeout(timeOut, START_TIMEOUT_MS);
    const abort = (): void => reject(new Error('Speech was stopped'));
    signal?.addEventListener('abort', abort);
    let microphone: NodeJS.Timeout | undefined;
    let said = '';
    let speaking = false;
    let held: Buffer | null = null;
    let quietChunks = 0;
    let chunksSinceText = 0;

    socket.on('error', reject);
    socket.on('close', () => reject(new Error('OpenAI closed the speech connection early')));
    socket.on('open', () => {
        socket.send(JSON.stringify({
            type: 'session.start',
            session: {
                model: LIVE_MODEL,
                instructions: `You are a text-to-speech engine. You only read out the scripts you are given, word for word, and never add anything. ${style}`,
                audio: { format: { type: 'audio/pcm', rate: 24_000 }, output: { voice: { id: voiceId } } },
            },
        }));
    });
    socket.on('message', (data) => {
        // Event types without a use here do not match the schema.
        const event = eventSchema.safeParse(JSON.parse(data.toString())).data;
        switch (event?.type) {
            case 'session.started':
                // The model only runs while it receives audio, so it gets silence.
                microphone = setInterval(() => {
                    socket.send(JSON.stringify({ type: 'session.input_audio.append', audio: Buffer.alloc(CHUNK_BYTES).toString('base64') }));
                }, CHUNK_MS);
                socket.send(JSON.stringify({
                    type: 'session.instructions.append',
                    delegation_id: null,
                    content: `Immediately say the following exactly and in full, then stay silent: ${text}`,
                }));
                break;
            case 'session.output_transcript.delta': {
                said = letters(said + event.delta);
                chunksSinceText = 0;
                // Text arrives slightly ahead of its sound, so little of a wrong answer is heard.
                if (said.length >= MIN_PREFIX_LETTERS && likeness(said, target.slice(0, said.length)) < MIN_PREFIX_LIKENESS) {
                    reject(new Error(`The voice said something else: ${said.slice(0, 200)}`));
                }
                break;
            }
            case 'session.output_audio.delta': {
                const pcm = Buffer.from(event.delta, 'base64');
                const loud = isLoud(pcm);
                if (!speaking && !loud) {
                    held = pcm;
                    break;
                }
                // The chunk before the first loud one can hold a soft first sound.
                if (!speaking && held) onAudio(held);
                if (!speaking) {
                    clearTimeout(timer);
                    timer = setTimeout(timeOut, START_TIMEOUT_MS + (target.length / LETTERS_PER_SECOND) * 1000);
                }
                speaking = true;
                onAudio(pcm);
                quietChunks = loud ? 0 : quietChunks + 1;
                chunksSinceText += 1;
                const isComplete = said.length >= target.length * 0.95;
                if (isComplete && quietChunks >= END_QUIET_CHUNKS && chunksSinceText >= END_AFTER_TEXT_CHUNKS) resolve();
                else if (quietChunks >= GIVE_UP_QUIET_CHUNKS) {
                    if (said.length >= target.length * 0.6) resolve();
                    else reject(new Error('The voice stopped early'));
                }
                break;
            }
            case 'error':
                reject(new Error(`OpenAI speech failed: ${event.error.message}`));
                break;
        }
    });
    try {
        await promise;
    } finally {
        clearTimeout(timer);
        clearInterval(microphone);
        signal?.removeEventListener('abort', abort);
        // Audio can still arrive while the connection closes.
        socket.removeAllListeners('message');
        socket.close();
    }
}

function isLoud(pcm: Buffer): boolean {
    for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
        if (Math.abs(pcm.readInt16LE(offset)) > LOUD_SAMPLE) return true;
    }
    return false;
}
