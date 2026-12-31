/**
 * Talks to the running voice server the way the phone does, with typed text or a recording.
 *
 *   HAPPY_HOME_DIR=~/.omp-happy pnpm exec tsx src/voice/evals/phone.ts say "new chat, what is two plus two"
 *   ... phone.ts audio <file.ogg>
 *   ... phone.ts commit <dialogId>
 *   ... phone.ts answer <dialogId> "no, the metronome one"
 *   ... phone.ts events
 *   ... phone.ts command overview     or replay
 *   ... phone.ts speak marin "BMW brakes, sending."
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open, seal } from '../voiceChannel';
import { readVoiceConfig } from '../voiceConfig';

const config = readVoiceConfig();
if (!config) throw new Error('Voice control is not set up. Turn it on in the phone app first.');
const key = Buffer.from(config.key, 'base64');
const [command, first = '', second = ''] = process.argv.slice(2);

const requests: Record<string, () => { header: Record<string, unknown>; body?: Buffer }> = {
    hello: () => ({ header: { type: 'hello' } }),
    say: () => ({ header: { type: 'turn', text: first } }),
    audio: () => ({ header: { type: 'turn' }, body: readFileSync(first) }),
    answer: () => ({ header: { type: 'turn', text: second, answering: first } }),
    commit: () => ({ header: { type: 'commit', dialogId: first } }),
    events: () => ({ header: { type: 'events', known: [] } }),
    command: () => ({ header: { type: 'command', command: first } }),
    heard: () => ({ header: { type: 'heard', eventId: first } }),
    speak: () => ({ header: { type: 'speak', voice: first, text: second, stream: true } }),
};

const build = requests[command];
if (!build) throw new Error(`Unknown command. Use one of: ${Object.keys(requests).join(', ')}`);
const { header, body } = build();
const startedAt = Date.now();
const response = await fetch(`http://127.0.0.1:${config.port}/`, {
    method: 'POST',
    body: new Uint8Array(seal(key, 'request', { id: randomUUID(), sentAt: Date.now(), ...header }, body)),
});
if (!response.ok) throw new Error(`Voice server answered ${response.status}`);
const received = Buffer.from(await response.arrayBuffer());
if (response.headers.get('x-voice-frames')) {
    let bytes = 0;
    let last: Record<string, unknown> = {};
    for (let offset = 0; offset < received.length;) {
        const end = offset + 4 + received.readUInt32BE(offset);
        const frame = open(key, 'response', received.subarray(offset + 4, end));
        last = frame.header;
        bytes += frame.body.length;
        offset = end;
    }
    console.log(`${(bytes / 48_000).toFixed(1)} s of speech, ending with ${JSON.stringify(last)}`);
} else {
    console.log(JSON.stringify(open(key, 'response', received).header, null, 2));
}
console.log(`${Date.now() - startedAt} ms`);
