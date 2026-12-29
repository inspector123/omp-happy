import * as React from 'react';
import { AppState, PermissionsAndroid, type Permission } from 'react-native';
import { requireOptionalNativeModule, type NativeModule } from 'expo';
import { apiSocket } from '@/sync/apiSocket';
import { storage } from '@/sync/storage';

export type HeadsetStem = 'left' | 'right';

export interface HeadsetVoiceStatus {
    running: boolean;
    /** False after a reboot until the app is opened: Android withholds the microphone. */
    microphone: boolean;
    airPods: 'disconnected' | 'connecting' | 'connected' | 'failed';
    airPodsError: string | null;
    workstation: 'unknown' | 'connected' | 'unreachable';
    lastError: string | null;
}

declare class HeadsetVoiceNativeModule extends NativeModule<{ onStatusChange: (status: HeadsetVoiceStatus) => void }> {
    readonly isSupported: boolean;
    getStatus(): HeadsetVoiceStatus;
    start(urls: string[], key: string, stem: HeadsetStem): void;
    resume(): void;
    stop(): void;
    hold(): void;
}

/** Android only. Null on iOS and web, and in builds made before this feature. */
const native = requireOptionalNativeModule<HeadsetVoiceNativeModule>('HeadsetVoice');

export const isHeadsetVoiceSupported = native?.isSupported === true;

/** Answer of the `voice-setup` machine RPC in happy-cli. */
interface VoiceSetup {
    urls: string[];
    key: string;
    canTranscribe: boolean;
}

const PERMISSIONS: Permission[] = [
    PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
    PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
    PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
];

export type EnableResult = 'enabled' | 'enabled-without-transcription' | 'permission-denied';

/** Turns voice on for a computer, or applies a changed computer or stem. */
export async function enableHeadsetVoice(machineId: string, stem: HeadsetStem): Promise<EnableResult> {
    if (!native) throw new Error('Headset voice is not available in this build');
    const answers = await PermissionsAndroid.requestMultiple(PERMISSIONS);
    const { RECORD_AUDIO, BLUETOOTH_CONNECT } = PermissionsAndroid.PERMISSIONS;
    if (answers[RECORD_AUDIO] !== 'granted' || answers[BLUETOOTH_CONNECT] !== 'granted') return 'permission-denied';
    const setup = await apiSocket.machineRPC<VoiceSetup, Record<string, never>>(machineId, 'voice-setup', {});
    native.start(setup.urls, setup.key, stem);
    storage.getState().applyLocalSettings({ headsetVoice: { machineId, stem } });
    return setup.canTranscribe ? 'enabled' : 'enabled-without-transcription';
}

export function disableHeadsetVoice(): void {
    native?.stop();
    storage.getState().applyLocalSettings({ headsetVoice: null });
}

export function startHeadsetConversation(): void {
    native?.hold();
}

export function useHeadsetVoiceStatus(): HeadsetVoiceStatus | null {
    const [status, setStatus] = React.useState(() => native?.getStatus() ?? null);
    React.useEffect(() => {
        if (!native) return;
        const subscription = native.addListener('onStatusChange', setStatus);
        setStatus(native.getStatus());
        return () => subscription.remove();
    }, []);
    return status;
}

/**
 * Restarts the service whenever the app comes to the screen without it, which
 * happens after a reboot or an app update.
 */
export function useHeadsetVoiceKeepAlive(): void {
    React.useEffect(() => {
        if (!native) return;
        const resume = (): void => {
            if (!storage.getState().localSettings.headsetVoice) return;
            const status = native.getStatus();
            if (!status.running || !status.microphone) native.resume();
        };
        if (AppState.currentState === 'active') resume();
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') resume();
        });
        return () => subscription.remove();
    }, []);
}
