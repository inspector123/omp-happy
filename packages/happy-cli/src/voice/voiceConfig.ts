import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { savedRepliesSchema, type SavedReplies } from './voiceService';

const DEFAULT_PORT = 40010;

const voiceConfigSchema = z.object({
    /** Base64 AES-256 key shared with the phone. */
    key: z.string(),
    port: z.number().int().default(DEFAULT_PORT),
    /** A file with only the key, or a .env file with an OPENAI_API_KEY line. */
    openaiKeyFile: z.string().optional(),
});

export type VoiceConfig = z.infer<typeof voiceConfigSchema>;

const configFile = (): string => join(configuration.happyHomeDir, 'voice.json');
const repliesFile = (): string => join(configuration.happyHomeDir, 'voice-replies.json');

/** Null until the phone turns voice control on. The voice server stays off until then. */
export function readVoiceConfig(): VoiceConfig | null {
    if (!existsSync(configFile())) return null;
    return voiceConfigSchema.parse(JSON.parse(readFileSync(configFile(), 'utf8')));
}

export function ensureVoiceConfig(): VoiceConfig {
    const existing = readVoiceConfig();
    if (existing) return existing;
    const created: VoiceConfig = { key: randomBytes(32).toString('base64'), port: DEFAULT_PORT };
    writePrivateFile(configFile(), created);
    return created;
}

/** Answers that chats owe and answers nobody heard yet. Null when there are none from before. */
export function loadReplies(): SavedReplies | null {
    if (!existsSync(repliesFile())) return null;
    try {
        return savedRepliesSchema.parse(JSON.parse(readFileSync(repliesFile(), 'utf8')));
    } catch (error) {
        logger.debug('[voice] Could not read the saved replies', error);
        return null;
    }
}

export function saveReplies(saved: SavedReplies): void {
    writePrivateFile(repliesFile(), saved);
}

function writePrivateFile(path: string, content: unknown): void {
    const partial = `${path}.tmp`;
    writeFileSync(partial, JSON.stringify(content, null, 2), { mode: 0o600 });
    renameSync(partial, path);
}

/** Read on each use, so adding the key needs no restart. */
export function readOpenAiKey(config: VoiceConfig): string | null {
    const configured = config.openaiKeyFile?.replace(/^~(?=\/)/, homedir());
    const file = configured ? resolve(configured) : join(configuration.happyHomeDir, 'openai.key');
    if (!existsSync(file)) return null;
    const text = readFileSync(file, 'utf8');
    const line = text.match(/^\s*(?:export\s+)?OPENAI_API_KEY\s*=\s*["']?([^"'\s#]+)/m);
    return line?.[1] ?? (/^\S+$/.test(text.trim()) ? text.trim() : null);
}

/** Addresses the phone can try, home network first. Virtual bridges are left out. */
export function voiceServerUrls(port: number): string[] {
    const addresses = Object.entries(networkInterfaces())
        .filter(([name]) => !/^(lo|docker|veth|virbr|br-)/.test(name))
        .flatMap(([, entries]) => entries ?? [])
        .filter((entry) => entry.family === 'IPv4' && !entry.internal)
        .map((entry) => entry.address);
    const isTailscale = (address: string): boolean => {
        const [first, second] = address.split('.').map(Number);
        return first === 100 && second >= 64 && second <= 127;
    };
    const isHome = (address: string): boolean => /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(address);
    return [...addresses.filter(isHome), ...addresses.filter(isTailscale)].map((address) => `http://${address}:${port}`);
}
