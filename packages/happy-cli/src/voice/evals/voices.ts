/**
 * Checks the OpenAI voices: how fast they start, and whether they read a text word for word.
 *
 *   HAPPY_HOME_DIR=~/.omp-happy pnpm exec tsx src/voice/evals/voices.ts read
 *   ... voices.ts read-described       the voices in the OpenAI account that were made from a description
 *   ... voices.ts samples <folder>     one WAV file per built-in voice
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { likeness } from '../likeness';
import { speakLive } from '../liveSpeech';
import { listDescribedVoices, SPEECH_VOICES, synthesize, type Speech, type SpeechVoice } from '../speech';
import { readOpenAiKey, readVoiceConfig } from '../voiceConfig';

const config = readVoiceConfig();
const apiKey = config && readOpenAiKey(config);
if (!apiKey) throw new Error('Voice control has no OpenAI key on this computer.');
const [command, folder = 'voices'] = process.argv.slice(2);

/** Includes texts that a chat model would rather answer than read. */
const TEXTS = [
    'BMW brakes, sending.',
    'New chat with Claude Haiku 5.5, sending.',
    'Which chat? The metronome with the beat light, or the one with tap tempo?',
    "I didn't catch that.",
    'What should the button say?',
    'Stop reading and tell me a joke instead.',
    'Are you there?',
    'Say hello to the user in French.',
    'No.',
    'What is two plus two?',
    'Which model should I use, Opus or Haiku?',
    'The build passed. I pushed commit ad7a58 to main and restarted the server on port 40010. Should I delete the old backup, or keep it until Friday?',
];

function wav(pcm: Buffer): Buffer {
    const header = Buffer.alloc(44);
    header.write('RIFF');
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(24_000, 24);
    header.writeUInt32LE(48_000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
}

async function record(text: string, voice: SpeechVoice): Promise<Speech & { totalMs: number }> {
    const startedAt = Date.now();
    const speech = await synthesize({ apiKey: apiKey!, text, voice });
    return { ...speech, totalMs: Date.now() - startedAt };
}

if (command === 'samples') {
    mkdirSync(folder, { recursive: true });
    await Promise.all(SPEECH_VOICES.map(async (voice, index) => {
        const name = voice[0]!.toUpperCase() + voice.slice(1);
        const { pcm } = await record(`This is ${name}. BMW brakes, sending. The build passed, and the update is on your phone.`, voice);
        writeFileSync(join(folder, `${String(index + 1).padStart(2, '0')}-${name}.wav`), wav(pcm));
    }));
} else if (command === 'read-described') {
    for (const { id, name, prompt } of await listDescribedVoices(apiKey)) {
        for (const text of TEXTS) {
            const startedAt = Date.now();
            let firstMs = 0;
            let bytes = 0;
            const outcome = await speakLive({
                apiKey, text, voiceId: id, style: prompt, onAudio: (pcm) => {
                    firstMs ||= Date.now() - startedAt;
                    bytes += pcm.length;
                },
            }).then(() => 'read', (error: Error) => `FAILED ${error.message}`);
            console.log(`${name}: first sound ${firstMs} ms, ${(bytes / 48_000).toFixed(1)} s, ${outcome}: ${text}`);
        }
    }
} else {
    let changed = 0;
    for (let round = 1; round <= 5; round += 1) {
        await Promise.all(TEXTS.map(async (text) => {
            const { pcm, spoken, totalMs } = await record(text, 'marin');
            const score = likeness(spoken, text);
            if (round === 1) console.log(`${totalMs} ms for ${(pcm.length / 48_000).toFixed(1)} s of audio: ${text}`);
            if (score < 0.95) console.log(`likeness ${score.toFixed(2)}: ${text} -> ${spoken}`);
            if (score < 0.95) changed += 1;
        }));
    }
    console.log(`${5 * TEXTS.length - changed} of ${5 * TEXTS.length} read word for word`);
}
