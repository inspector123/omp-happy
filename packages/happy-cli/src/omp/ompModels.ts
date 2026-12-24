import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defaultRunOmpJson } from './ompUsage';

/** One model offered by the OMP catalog on this machine. */
export interface OmpModelOption {
    key: string;
    name: string;
    description?: string | null;
    thinkingLevels?: string[];
}

/** Snapshot served by the `omp-models` machine RPC. */
export interface OmpModelsSnapshot {
    models: OmpModelOption[];
    defaultModel: string | null;
    defaultThinkingLevel?: string | null;
    fetchedAt: number | null;
    refreshing: boolean;
    error: string | null;
}

export interface CollectOmpModelsOptions {
    /** Test seam: replaces spawning the real omp binary. */
    runOmpJson?: (args: string[], timeoutMs: number) => Promise<unknown>;
    /** Test seam: replaces reading MRU model keys from ~/.omp/agent/agent.db. */
    readMruOrder?: () => Promise<string[]>;
    /** Test seam: replaces statting OMP config/catalog files for cache invalidation. */
    readConfigStamp?: () => string | null;
    now?: number;
    env?: NodeJS.ProcessEnv;
    home?: string;
    /** Test seam: how long to wait for the catalog before answering "refreshing". */
    refreshWaitMs?: number;
    /** Ignore the cached snapshot and start a refresh. */
    force?: boolean;
}

// `omp models --json` can take longer than the server's 30 s machine-RPC call
// timeout when uncached providers refresh over the network. The daemon
// therefore keeps the last catalog in memory, answers from it while the on-disk
// OMP config/catalog files are unchanged, and refreshes in the background; the
// app polls while `refreshing` is true.
const MODEL_FETCH_TIMEOUT_MS = 150_000;
const REFRESH_WAIT_MS = 10_000;
const SNAPSHOT_TTL_MS = 5 * 60_000;

/** Built-in OMP model roles in priority order (mirrors oh-my-pi MODEL_ROLE_IDS). */
const MODEL_ROLE_ORDER = [
    'default',
    'smol',
    'slow',
    'vision',
    'plan',
    'designer',
    'commit',
    'tiny',
    'task',
    'advisor',
] as const;

const EFFORT_SUFFIX_RE = /:(?:off|minimal|low|medium|high|xhigh|max|auto)$/i;
const DATE_SUFFIX_RE = /-(\d{8})$/;
const LATEST_SUFFIX_RE = /-latest$/;
const STAMP_FILES = ['models.db', 'config.yml', 'models.yml', 'agent.db'] as const;

const catalogSchema = z.object({
    models: z.array(z.unknown()),
});

const VALID_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const VALID_DEFAULT_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']);

const modelEntrySchema = z.object({
    selector: z.string(),
    name: z.string().optional(),
    thinking: z.array(z.string()).optional(),
});

const rolesSchema = z.object({
    value: z.record(z.string(), z.unknown()),
});

const defaultThinkingSchema = z.object({
    value: z.unknown(),
});

function resolveOmpAgentDir(env: NodeJS.ProcessEnv, home: string): string {
    const override = env.PI_CODING_AGENT_DIR?.trim();
    if (override) {
        return override;
    }
    return join(home, '.omp', 'agent');
}

/**
 * Lightweight fingerprint of the OMP files that affect model availability,
 * provider filtering, roles, and recency ordering.
 */
export function readOmpConfigStamp(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
    const agentDir = resolveOmpAgentDir(env, home);
    return STAMP_FILES.map((file) => {
        try {
            const stat = statSync(join(agentDir, file));
            return `${file}:${Math.trunc(stat.mtimeMs)}:${stat.size}`;
        } catch {
            return `${file}:missing`;
        }
    }).join('|');
}

/**
 * Read OMP's most-recently-used model order from `~/.omp/agent/agent.db`.
 * Returns an empty list if sqlite or the database is unavailable.
 */
export async function readOmpMruOrder(
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir(),
): Promise<string[]> {
    const dbPath = join(resolveOmpAgentDir(env, home), 'agent.db');
    if (!existsSync(dbPath)) {
        return [];
    }
    try {
        const sqlite = await import('node:sqlite');
        if (typeof sqlite.DatabaseSync !== 'function') {
            return [];
        }
        const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
            const rows = db.prepare(
                'SELECT model_key FROM model_usage ORDER BY last_used_at DESC',
            ).all() as Array<{ model_key?: unknown }>;
            return rows
                .map((row) => (typeof row.model_key === 'string' ? row.model_key.trim() : ''))
                .filter((key) => key.length > 0);
        } finally {
            db.close();
        }
    } catch {
        return [];
    }
}

function splitSelector(selector: string): { provider: string; id: string } {
    const slash = selector.indexOf('/');
    if (slash < 0) {
        return { provider: '', id: selector };
    }
    return { provider: selector.slice(0, slash), id: selector.slice(slash + 1) };
}

/**
 * Extract the primary version number from a model ID (mirrors oh-my-pi's
 * `extractVersionNumber` in `model-browser.ts`).
 */
function extractVersionNumber(id: string): number {
    const dotMatch = id.match(/(?:^|[-_])(\d+\.\d+)/);
    if (dotMatch) return Number.parseFloat(dotMatch[1]);
    const dashMatch = id.match(/(?:^|[-_])(\d{1,2})-(\d{1,2})(?=-|$)/);
    if (dashMatch) return Number.parseFloat(`${dashMatch[1]}.${dashMatch[2]}`);
    const singleMatch = id.match(/(?:^|[-_])(\d+)/);
    if (singleMatch) return Number.parseFloat(singleMatch[1]);
    return 0;
}

function stripEffortSuffix(selector: string): string {
    return selector.trim().replace(EFFORT_SUFFIX_RE, '');
}

/**
 * Parse `omp config get modelRoles --json` into role -> canonical `provider/id`.
 */
export function normalizeOmpModelRoles(payload: unknown): Record<string, string> {
    const parsed = rolesSchema.safeParse(payload);
    if (!parsed.success) {
        return {};
    }
    const roles: Record<string, string> = {};
    for (const [role, raw] of Object.entries(parsed.data.value)) {
        if (typeof raw !== 'string') continue;
        const normalized = stripEffortSuffix(raw);
        if (normalized) {
            roles[role] = normalized;
        }
    }
    return roles;
}

/**
 * Sort models in the same order as OMP's interactive `/model` picker:
 * configured roles first, then most-recently-used (`model_usage`), then per
 * provider by version descending and recency (`-latest`, newest date first).
 */
export function sortOmpModelCatalog(
    models: readonly OmpModelOption[],
    options: {
        roles?: Record<string, string>;
        mruOrder?: readonly string[];
    } = {},
): OmpModelOption[] {
    const roles = options.roles ?? {};
    const mruIndex = new Map<string, number>();
    for (const [index, key] of (options.mruOrder ?? []).entries()) {
        if (!mruIndex.has(key)) {
            mruIndex.set(key, index);
        }
    }

    const roleRankBySelector = new Map<string, number>();
    for (const [rank, role] of MODEL_ROLE_ORDER.entries()) {
        const selector = roles[role];
        if (selector && !roleRankBySelector.has(selector)) {
            roleRankBySelector.set(selector, rank);
        }
    }

    return [...models].sort((a, b) => {
        const aRank = roleRankBySelector.get(a.key) ?? MODEL_ROLE_ORDER.length;
        const bRank = roleRankBySelector.get(b.key) ?? MODEL_ROLE_ORDER.length;
        if (aRank !== bRank) return aRank - bRank;

        const aMru = mruIndex.get(a.key) ?? Number.MAX_SAFE_INTEGER;
        const bMru = mruIndex.get(b.key) ?? Number.MAX_SAFE_INTEGER;
        if (aMru !== bMru) return aMru - bMru;

        const left = splitSelector(a.key);
        const right = splitSelector(b.key);
        const providerCmp = left.provider.localeCompare(right.provider);
        if (providerCmp !== 0) return providerCmp;

        const aVer = extractVersionNumber(left.id);
        const bVer = extractVersionNumber(right.id);
        if (aVer !== bVer) return bVer - aVer;

        const aIsLatest = LATEST_SUFFIX_RE.test(left.id);
        const bIsLatest = LATEST_SUFFIX_RE.test(right.id);
        const aDate = left.id.match(DATE_SUFFIX_RE)?.[1] ?? '';
        const bDate = right.id.match(DATE_SUFFIX_RE)?.[1] ?? '';

        const aHasRecency = aIsLatest || aDate !== '';
        const bHasRecency = bIsLatest || bDate !== '';
        if (aHasRecency !== bHasRecency) return aHasRecency ? -1 : 1;
        if (!aHasRecency) return left.id.localeCompare(right.id);

        if (aIsLatest !== bIsLatest) return aIsLatest ? -1 : 1;
        if (aDate && bDate) return bDate.localeCompare(aDate);
        return left.id.localeCompare(right.id);
    });
}

/**
 * Map the CLI catalog to picker options. Selectors are unique keys; the
 * display name becomes a searchable description when it differs.
 */
export function normalizeOmpModelCatalog(payload: unknown): OmpModelOption[] {
    const parsed = catalogSchema.safeParse(payload);
    if (!parsed.success) {
        throw new Error('OMP model catalog response is invalid');
    }

    const seen = new Set<string>();
    const models: OmpModelOption[] = [];
    for (const candidate of parsed.data.models) {
        const entry = modelEntrySchema.safeParse(candidate);
        if (!entry.success) {
            continue;
        }
        const selector = entry.data.selector.trim();
        if (!selector || seen.has(selector)) {
            continue;
        }
        seen.add(selector);

        const displayName = entry.data.name?.trim() ?? '';
        const thinkingLevels = entry.data.thinking
            ?.map((level) => level.trim().toLowerCase())
            .filter((level) => VALID_THINKING_LEVELS.has(level));
        models.push({
            key: selector,
            name: selector,
            description: displayName && displayName !== selector ? displayName : null,
            ...(thinkingLevels && thinkingLevels.length > 0 ? { thinkingLevels } : {}),
        });
    }
    return models;
}

export function normalizeOmpDefaultThinkingLevel(payload: unknown): string | null {
    const parsed = defaultThinkingSchema.safeParse(payload);
    if (!parsed.success || typeof parsed.data.value !== 'string') {
        return null;
    }
    const normalized = parsed.data.value.trim().toLowerCase();
    return VALID_DEFAULT_THINKING_LEVELS.has(normalized) ? normalized : null;
}

export function normalizeOmpDefaultModel(payload: unknown): string | null {
    const parsed = rolesSchema.safeParse(payload);
    if (!parsed.success) {
        return null;
    }
    const raw = parsed.data.value.default;
    if (typeof raw !== 'string') {
        return null;
    }
    const configuredDefault = raw.trim();
    return configuredDefault ? configuredDefault : null;
}

interface ModelSnapshotData {
    models: OmpModelOption[];
    defaultModel: string | null;
    defaultThinkingLevel: string | null;
    at: number;
    stamp: string | null;
}

interface ModelFetchResult {
    data: ModelSnapshotData | null;
    error: string | null;
}

let cachedSnapshot: ModelSnapshotData | null = null;
let inFlightFetch: Promise<ModelFetchResult> | null = null;

function startModelFetch(
    runOmpJson: (args: string[], timeoutMs: number) => Promise<unknown>,
    readMruOrder: () => Promise<string[]>,
    readConfigStamp: () => string | null,
): Promise<ModelFetchResult> {
    if (inFlightFetch) return inFlightFetch;
    const promise = (async (): Promise<ModelFetchResult> => {
        try {
            const [catalog, rolesPayload, defaultThinkingPayload, mruOrder] = await Promise.all([
                runOmpJson(['models', '--json'], MODEL_FETCH_TIMEOUT_MS),
                runOmpJson(['config', 'get', 'modelRoles', '--json'], MODEL_FETCH_TIMEOUT_MS)
                    .catch(() => null),
                runOmpJson(['config', 'get', 'defaultThinkingLevel', '--json'], MODEL_FETCH_TIMEOUT_MS)
                    .catch(() => null),
                readMruOrder().catch(() => []),
            ]);
            const roles = normalizeOmpModelRoles(rolesPayload);
            const models = sortOmpModelCatalog(normalizeOmpModelCatalog(catalog), { roles, mruOrder });
            return {
                data: {
                    models,
                    defaultModel: normalizeOmpDefaultModel(rolesPayload),
                    defaultThinkingLevel: normalizeOmpDefaultThinkingLevel(defaultThinkingPayload),
                    at: Date.now(),
                    // Read the stamp after `omp models --json` settles so its
                    // own cache metadata writes do not trigger a second refresh.
                    stamp: readConfigStamp(),
                },
                error: null,
            };
        } catch (error) {
            return { data: null, error: error instanceof Error ? error.message : String(error) };
        } finally {
            inFlightFetch = null;
        }
    })();
    inFlightFetch = promise;
    return promise;
}

/**
 * Build the model catalog snapshot for one machine. Never throws: a failed
 * refresh reports its error and keeps the last good snapshot.
 */
export async function collectOmpModels(options: CollectOmpModelsOptions = {}): Promise<OmpModelsSnapshot> {
    const now = options.now ?? Date.now();
    const env = options.env ?? process.env;
    const home = options.home ?? homedir();
    const waitMs = options.refreshWaitMs ?? REFRESH_WAIT_MS;
    const isSyntheticTest = options.runOmpJson !== undefined && options.home === undefined;
    const runOmpJson = options.runOmpJson
        ?? ((args: string[], timeoutMs: number) => defaultRunOmpJson(args, timeoutMs, env, home));
    const readMruOrder = options.readMruOrder
        ?? (isSyntheticTest ? () => Promise.resolve([]) : () => readOmpMruOrder(env, home));
    const readConfigStamp = options.readConfigStamp
        ?? (isSyntheticTest ? () => null : () => readOmpConfigStamp(env, home));

    const currentStamp = readConfigStamp();
    const stampChanged = cachedSnapshot !== null
        && currentStamp !== null
        && cachedSnapshot.stamp !== currentStamp;
    const cacheAge = cachedSnapshot ? now - cachedSnapshot.at : Number.POSITIVE_INFINITY;
    let refreshing = false;
    let error: string | null = null;

    if (!cachedSnapshot || cacheAge > SNAPSHOT_TTL_MS || stampChanged || options.force === true) {
        const fetch = startModelFetch(runOmpJson, readMruOrder, readConfigStamp);
        const deadline = Promise.withResolvers<{ done: false }>();
        const timer = setTimeout(() => deadline.resolve({ done: false }), waitMs);
        timer.unref?.();
        const settled = await Promise.race([
            fetch.then((result) => ({ done: true as const, result })),
            deadline.promise,
        ]);
        clearTimeout(timer);
        if (settled.done) {
            if (settled.result.data) {
                cachedSnapshot = settled.result.data;
            } else {
                error = settled.result.error;
            }
        } else {
            refreshing = true;
        }
    }

    return {
        models: cachedSnapshot?.models ?? [],
        defaultModel: cachedSnapshot?.defaultModel ?? null,
        defaultThinkingLevel: cachedSnapshot?.defaultThinkingLevel ?? null,
        fetchedAt: cachedSnapshot?.at ?? null,
        refreshing,
        error,
    };
}

/** Test seam: drop the cached snapshot and in-flight state between cases. */
export function resetOmpModelsCacheForTests(): void {
    cachedSnapshot = null;
    inFlightFetch = null;
}
