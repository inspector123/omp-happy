/** Only the letters and digits, in lower case. */
export function letters(text: string): string {
    return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Share of letter pairs that two texts have in common, from 0 to 1. Ignores spacing and punctuation. */
export function likeness(first: string, second: string): number {
    const pairs = (text: string): string[] => {
        const kept = letters(text);
        return Array.from({ length: Math.max(kept.length - 1, 0) }, (_, index) => kept.slice(index, index + 2));
    };
    const wanted = pairs(first);
    const rest = pairs(second);
    const total = wanted.length + rest.length;
    let shared = 0;
    for (const pair of wanted) {
        const index = rest.indexOf(pair);
        if (index < 0) continue;
        rest.splice(index, 1);
        shared += 1;
    }
    return total === 0 ? 1 : (2 * shared) / total;
}
