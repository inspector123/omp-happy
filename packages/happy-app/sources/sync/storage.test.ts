import { describe, expect, it, vi } from 'vitest';

vi.mock('./sync', () => ({
    sync: {},
}));

vi.mock('./persistence', () => ({
    loadSettings: () => ({}),
    saveSettings: vi.fn(),
    loadLocalSettings: () => ({}),
    saveLocalSettings: vi.fn(),
    loadPurchases: () => ({}),
    savePurchases: vi.fn(),
    loadProfile: () => null,
    saveProfile: vi.fn(),
    loadSessionDrafts: () => ({}),
    saveSessionDrafts: vi.fn(),
    loadSessionPermissionModes: () => ({}),
    saveSessionPermissionModes: vi.fn(),
    loadSessionModelModes: () => ({}),
    saveSessionModelModes: vi.fn(),
    loadSessionEffortLevels: () => ({}),
    saveSessionEffortLevels: vi.fn(),
}));

vi.mock('@/realtime/RealtimeSession', () => ({
    getCurrentRealtimeSessionId: () => null,
    getVoiceSession: () => null,
}));

vi.mock('@/components/tools/knownTools', () => ({
    isMutableTool: () => false,
}));

vi.mock('@/text', () => ({
    t: (key: string) => key,
}));

import { storage } from './storage';
import type { AgentState, Metadata, Session } from './storageTypes';

const OMP_MODELS = [
    { code: 'anthropic/claude-opus-5-5', value: 'Claude Opus 5.5' },
    { code: 'zlocal/glm-5.3-flash', value: 'GLM 5.3 Flash' },
];

// Version 1 is what runOmp writes before the OMP bridge is ready; version 2
// adds the bridge's model list.
const FLAVOR_ONLY: Metadata = { path: '/home/user', host: 'amd', flavor: 'omp' };
const WITH_MODELS: Metadata = { ...FLAVOR_ONLY, models: OMP_MODELS, currentModelCode: 'zlocal/glm-5.3-flash' };

function snapshot(
    id: string,
    metadata: Metadata,
    metadataVersion: number,
    agentState: AgentState | null = null,
    agentStateVersion = 0,
): Omit<Session, 'presence'> {
    return {
        id,
        seq: 0,
        createdAt: 1_000,
        updatedAt: 1_000 + metadataVersion,
        active: true,
        activeAt: 1_000,
        metadata,
        metadataVersion,
        agentState,
        agentStateVersion,
        thinking: false,
        thinkingAt: 0,
    };
}

describe('applySessions version ordering', () => {
    it('keeps the model list when an older metadata snapshot arrives after it', () => {
        // Fetch returns version 1, the version 2 update applies, then the
        // version 1 update-session handler resumes after the sync queue drains.
        storage.getState().applySessions([snapshot('stale-meta', FLAVOR_ONLY, 1)]);
        storage.getState().applySessions([snapshot('stale-meta', WITH_MODELS, 2)]);
        storage.getState().applySessions([snapshot('stale-meta', FLAVOR_ONLY, 1)]);

        const session = storage.getState().sessions['stale-meta'];
        expect(session.metadataVersion).toBe(2);
        expect(session.metadata?.models).toEqual(OMP_MODELS);
        expect(session.metadata?.currentModelCode).toBe('zlocal/glm-5.3-flash');
    });

    it('applies newer metadata over older metadata', () => {
        storage.getState().applySessions([snapshot('newer-meta', FLAVOR_ONLY, 1)]);
        storage.getState().applySessions([snapshot('newer-meta', WITH_MODELS, 2)]);

        expect(storage.getState().sessions['newer-meta'].metadata?.models).toEqual(OMP_MODELS);
    });

    it('keeps the newer agent state while still applying other fields of a stale snapshot', () => {
        const pending: AgentState = { requests: { call1: { tool: 'bash', arguments: {} } } };
        const resolved: AgentState = { requests: {} };
        storage.getState().applySessions([snapshot('stale-state', WITH_MODELS, 2, resolved, 5)]);
        storage.getState().applySessions([{ ...snapshot('stale-state', WITH_MODELS, 2, pending, 4), thinking: true }]);

        const session = storage.getState().sessions['stale-state'];
        expect(session.agentStateVersion).toBe(5);
        expect(session.agentState).toEqual(resolved);
        expect(session.thinking).toBe(true);
    });
});
