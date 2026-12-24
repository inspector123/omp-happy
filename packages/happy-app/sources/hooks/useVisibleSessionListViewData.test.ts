import { describe, expect, it, vi } from 'vitest';

vi.mock('@/sync/storage', () => ({}));

import type { SessionListViewItem, SessionRowData } from '@/sync/storage';
import { filterSessionListViewData } from './useVisibleSessionListViewData';

function row(id: string, name: string, machineId: string, active: boolean): SessionRowData {
    return {
        id,
        name,
        subtitle: 'zarathustra',
        avatarId: id,
        flavor: 'omp',
        state: active ? 'waiting' : 'disconnected',
        hasDraft: false,
        active,
        machineId,
        path: `/home/user/${id}`,
        homeDir: '/home/user',
        completedTodosCount: 0,
        totalTodosCount: 0,
        hasUnread: false,
    };
}

const ACTIVE = [
    row('ernie', 'ERNIE: Serve ERNIE Flash docker config', 'z', true),
    row('chat', 'New chat', 'workstation', true),
];
const AUDIO = row('audio', 'Laptop 192.168.0.197: no audio', 'z', false);
const FORK = row('fork', 'Fork: Job search inbox', 'workstation', false);
const TRAVEL = row('travel', 'TRAVEL: Explain travel excuse', 'z', false);

const DATA: SessionListViewItem[] = [
    { type: 'active-sessions', sessions: ACTIVE },
    { type: 'header', title: 'Yesterday' },
    { type: 'session', session: AUDIO },
    { type: 'session', session: FORK },
    { type: 'header', title: '3 days ago' },
    { type: 'session', session: TRAVEL },
];

const MACHINE_NAMES = { z: 'z', workstation: 'workstation' };

describe('session list search and machine filter', () => {
    it('filters archived sessions by search text and keeps every active session', () => {
        expect(filterSessionListViewData(DATA, { search: 'travel', machineId: null }, MACHINE_NAMES)).toEqual([
            { type: 'active-sessions', sessions: ACTIVE },
            { type: 'header', title: '3 days ago' },
            { type: 'session', session: TRAVEL },
        ]);
    });

    it('filters archived sessions by machine and keeps active sessions on other machines', () => {
        expect(filterSessionListViewData(DATA, { search: '', machineId: 'workstation' }, MACHINE_NAMES)).toEqual([
            { type: 'active-sessions', sessions: ACTIVE },
            { type: 'header', title: 'Yesterday' },
            { type: 'session', session: FORK },
        ]);
    });
});
