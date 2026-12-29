import type { OmpModelOption } from '@/omp/ompModels';

const NUMBER_WORDS: Record<string, string> = {
    zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const FILLER: Record<string, true> = {
    the: true, model: true, version: true, point: true, dot: true, latest: true, newest: true, please: true,
};
const DATED = /-\d{8}$/;

/**
 * Finds the catalog model for a spoken name such as "Opus", "opus five five"
 * or "GPT 6 Astra". An exact version wins, then the newest version, then the
 * catalog's own order, which puts recently used models first.
 */
export function resolveSpokenModel(spoken: string, models: readonly OmpModelOption[]): OmpModelOption | null {
    const { words, version } = parseSpoken(spoken);
    if (words.length === 0 && !version) return null;
    let best: { model: OmpModelOption; exact: boolean; version: number } | null = null;
    for (const model of models) {
        if (DATED.test(model.key)) continue;
        const text = `${model.key} ${model.description ?? ''}`.toLowerCase();
        const available = new Set(text.split(/[^a-z0-9]+/));
        if (!words.every((word) => available.has(word))) continue;
        const modelVersion = modelVersionOf(model.key);
        const exact = version !== null && modelVersion === version;
        if (version && !exact && modelVersion.split('.')[0] !== version) continue;
        const candidate = { model, exact, version: Number.parseFloat(modelVersion) || 0 };
        if (!best || (candidate.exact && !best.exact) || (candidate.exact === best.exact && candidate.version > best.version)) {
            best = candidate;
        }
    }
    return best?.model ?? null;
}

/** "Claude Opus 5.5" when the catalog has a display name, otherwise the id in words. */
export function modelDisplayName(model: OmpModelOption): string {
    return model.description ?? model.key.slice(model.key.indexOf('/') + 1).replace(/(\d)-(?=\d)/g, '$1.').replace(/-/g, ' ');
}

function parseSpoken(spoken: string): { words: string[]; version: string | null } {
    const tokens = spoken.toLowerCase().split(/[^a-z0-9.]+/)
        .map((token) => NUMBER_WORDS[token] ?? token.replace(/^\.+|\.+$/g, ''))
        .filter((token) => token.length > 0 && !FILLER[token]);
    // "gpt6" and "opus5.5" arrive as one token.
    const parts = tokens.flatMap((token) => token.match(/[a-z]+|\d+(?:\.\d+)?/g) ?? []);
    const numbers = parts.filter((part) => /^\d/.test(part));
    return {
        words: parts.filter((part) => /^[a-z]/.test(part)),
        version: numbers.length > 0 ? numbers.slice(0, 2).join('.') : null,
    };
}

function modelVersionOf(key: string): string {
    const match = key.slice(key.indexOf('/') + 1).match(/(\d+)(?:[.-](\d{1,2})(?!\d))?/);
    if (!match) return '';
    return match[2] ? `${match[1]}.${match[2]}` : match[1];
}
