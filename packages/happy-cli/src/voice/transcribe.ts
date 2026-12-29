import { z } from 'zod';

const TRANSCRIBE_MODEL = 'gpt-transcribe';
const TIMEOUT_MS = 20_000;

const transcriptionSchema = z.object({ text: z.string() });

export interface TranscribeOptions {
    apiKey: string;
    audio: Buffer;
    /** Names the speaker is likely to use, such as chat titles. */
    keywords: string[];
    fetchImpl?: typeof fetch;
}

/** Sends one WAV recording to OpenAI and returns its text. */
export async function transcribe({ apiKey, audio, keywords, fetchImpl = fetch }: TranscribeOptions): Promise<string> {
    const form = new FormData();
    form.set('model', TRANSCRIBE_MODEL);
    form.set('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'voice.wav');
    form.set('response_format', 'json');
    form.set('prompt', 'A developer giving a spoken instruction to one of several AI coding chats.');
    form.append('languages[]', 'en');
    for (const keyword of keywords) form.append('keywords[]', keyword);
    const response = await fetchImpl('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`OpenAI transcription failed with ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    return transcriptionSchema.parse(await response.json()).text.trim();
}
