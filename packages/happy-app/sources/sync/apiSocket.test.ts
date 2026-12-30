import { describe, expect, it, vi } from 'vitest';
import { apiSocket, shouldConnectSyncSocket } from './apiSocket';

const { io } = vi.hoisted(() => ({
    io: vi.fn((_endpoint: string) => ({ on: vi.fn(), onAny: vi.fn(), disconnect: vi.fn() })),
}));
vi.mock('socket.io-client', () => ({ io }));

vi.mock('react-native', () => ({
    AppState: { currentState: 'active' },
    Platform: { OS: 'web' },
}));
vi.mock('expo-constants', () => ({
    default: { expoConfig: { version: '1.0.0' } },
}));
vi.mock('@/auth/tokenStorage', () => ({
    TokenStorage: {},
}));
vi.mock('./storage', () => ({
    storage: { getState: () => ({ localSettings: { verboseLogging: false } }) },
}));

describe('shouldConnectSyncSocket', () => {
    it('keeps mobile realtime connections only while the app is active', () => {
        expect(shouldConnectSyncSocket('active', 'android')).toBe(true);
        expect(shouldConnectSyncSocket('inactive', 'android')).toBe(false);
        expect(shouldConnectSyncSocket('background', 'android')).toBe(false);
        expect(shouldConnectSyncSocket('active', 'ios')).toBe(true);
        expect(shouldConnectSyncSocket('background', 'ios')).toBe(false);
    });

    it('keeps web and desktop connections available across visibility changes', () => {
        expect(shouldConnectSyncSocket('active', 'web')).toBe(true);
        expect(shouldConnectSyncSocket('background', 'web')).toBe(true);
    });
});

describe('updateEndpoint', () => {
    it('drops the old server connection and dials the new address', () => {
        apiSocket.initialize({ endpoint: 'http://old:40004', token: 'token' }, {} as any);
        const oldSocket = io.mock.results[0].value;

        apiSocket.updateEndpoint('http://new:40004');

        expect(oldSocket.disconnect).toHaveBeenCalledTimes(1);
        expect(io.mock.calls.map(([endpoint]) => endpoint)).toEqual(['http://old:40004', 'http://new:40004']);
    });
});
