import * as React from 'react';
import { AppState, PermissionsAndroid, type Permission } from 'react-native';
import { requireOptionalNativeModule, type NativeModule } from 'expo';
import { apiSocket } from '@/sync/apiSocket';
import { storage } from '@/sync/storage';
import type { Machine } from '@/sync/storageTypes';
import { machineDisplayName } from '@/utils/machineUtils';

export type HeadsetStem = 'left' | 'right';

export interface HeadsetVoiceStatus {
    running: boolean;
    /** False after a reboot until the app is opened: Android withholds the microphone. */
    microphone: boolean;
    airPods: 'disconnected' | 'connecting' | 'connected' | 'failed';
    airPodsError: string | null;
    /** Machine id that new messages go to. The switch in the Android notification changes it too. */
    computer: string | null;
    workstation: 'unknown' | 'connected' | 'unreachable';
    lastError: string | null;
}

interface VoiceComputer {
    id: string;
    name: string;
    urls: string[];
    key: string;
}

declare class HeadsetVoiceNativeModule extends NativeModule<{ onStatusChange: (status: HeadsetVoiceStatus) => void }> {
    readonly isSupported: boolean;
    getStatus(): HeadsetVoiceStatus;
    start(computer: VoiceComputer, stem: HeadsetStem): void;
    addComputer(computer: VoiceComputer): void;
    resume(): void;
    stop(): void;
    hold(): void;
    getSpeechRatePercent(): number;
    setSpeechRatePercent(percent: number): void;
    getVoice(): string;
    setVoice(voice: string, sample: string): void;
    getAlwaysPhoneMicrophone(): boolean;
    setAlwaysPhoneMicrophone(on: boolean): void;
}

/** Android only. Null on iOS and web, and in builds made before this feature. */
const native = requireOptionalNativeModule<HeadsetVoiceNativeModule>('HeadsetVoice');

export const isHeadsetVoiceSupported = native?.isSupported === true;

/** Answer of the `voice-setup` machine RPC in happy-cli. */
interface VoiceSetup {
    urls: string[];
    key: string;
    canTranscribe: boolean;
    /** Missing on computers with an older Happy. */
    describedVoices?: HeadsetVoiceOption[];
}

const PERMISSIONS: Permission[] = [
    PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
    PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
    PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
];

export type EnableResult = 'enabled' | 'enabled-without-transcription' | 'permission-denied';

/** Computers without the voice service would only answer with an error. */
export function hasVoiceControl(machine: Machine): boolean {
    return machine.active && machine.metadata?.voiceControl === true;
}

async function setUpComputer(machine: Machine): Promise<{ computer: VoiceComputer; canTranscribe: boolean }> {
    const { urls, key, canTranscribe } = await apiSocket.machineRPC<VoiceSetup, Record<string, never>>(machine.id, 'voice-setup', {});
    return { computer: { id: machine.id, name: machineDisplayName(machine), urls, key }, canTranscribe };
}

/** Turns voice on, switches to another computer, or applies a changed stem. */
export async function enableHeadsetVoice(machine: Machine, stem: HeadsetStem): Promise<EnableResult> {
    if (!native) throw new Error('Headset voice is not available in this build');
    const answers = await PermissionsAndroid.requestMultiple(PERMISSIONS);
    const { RECORD_AUDIO, BLUETOOTH_CONNECT } = PermissionsAndroid.PERMISSIONS;
    if (answers[RECORD_AUDIO] !== 'granted' || answers[BLUETOOTH_CONNECT] !== 'granted') return 'permission-denied';
    const { computer, canTranscribe } = await setUpComputer(machine);
    native.start(computer, stem);
    storage.getState().applyLocalSettings({ headsetVoice: { machineId: machine.id, stem } });
    return canTranscribe ? 'enabled' : 'enabled-without-transcription';
}

export function disableHeadsetVoice(): void {
    native?.stop();
    storage.getState().applyLocalSettings({ headsetVoice: null });
}

/** Speed of the spoken replies. 100 is the voice's normal speed. */
export function getSpeechRatePercent(): number {
    return native?.getSpeechRatePercent() ?? 100;
}

export function setSpeechRatePercent(percent: number): void {
    native?.setSpeechRatePercent(percent);
}

/** Records with the phone's microphone even without a car. In a car it is used anyway. */
export function getAlwaysPhoneMicrophone(): boolean {
    return native?.getAlwaysPhoneMicrophone() ?? false;
}

export function setAlwaysPhoneMicrophone(on: boolean): void {
    native?.setAlwaysPhoneMicrophone(on);
}

export interface HeadsetVoiceOption {
    /** Empty for the phone's own voice. */
    id: string;
    name: string;
}

/** OpenAI's voices, its two recommended ones first. `SPEECH_VOICES` in happy-cli has the same names. */
export const HEADSET_VOICES: HeadsetVoiceOption[] = ['Marin', 'Cedar', 'Alloy', 'Ash', 'Ballad', 'Coral', 'Echo', 'Sage', 'Shimmer', 'Verse']
    .map((name) => ({ id: name.toLowerCase(), name }));

/** Voices in the user's OpenAI account that were made from a description. */
export async function loadDescribedVoices(machine: Machine): Promise<HeadsetVoiceOption[]> {
    const { describedVoices = [] } = await apiSocket.machineRPC<VoiceSetup, Record<string, never>>(machine.id, 'voice-setup', {});
    return describedVoices;
}

export function getHeadsetVoice(): string {
    return native?.getVoice() ?? '';
}

/** Also says a sample, so the voices can be compared by tapping them. */
export function setHeadsetVoice({ id, name }: HeadsetVoiceOption): void {
    native?.setVoice(id, `This is ${name}. The build passed, and your message was sent.`);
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
 * happens after a reboot or an app update. Also keeps the service's list of
 * computers current, so its notification can switch between them.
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

    // A string, so machine heartbeats do not render the whole app again.
    const computers = storage((state) => state.isDataReady && state.localSettings.headsetVoice
        ? Object.values(state.machines).filter(hasVoiceControl).map((machine) => `${machine.id} ${machineDisplayName(machine)}`).sort().join('\n')
        : '');
    React.useEffect(() => {
        if (!native || !computers) return;
        let cancelled = false;
        void (async () => {
            const { machines, localSettings } = storage.getState();
            // The service makes the first computer it hears about the current one.
            const isSaved = (machine: Machine): number => Number(machine.id === localSettings.headsetVoice?.machineId);
            for (const machine of Object.values(machines).filter(hasVoiceControl).sort((a, b) => isSaved(b) - isSaved(a))) {
                try {
                    const { computer } = await setUpComputer(machine);
                    if (cancelled || !storage.getState().localSettings.headsetVoice) return;
                    native.addComputer(computer);
                } catch (error) {
                    console.warn(`[headset voice] ${machineDisplayName(machine)} did not answer`, error);
                }
            }
        })();
        return () => { cancelled = true; };
    }, [computers]);
}
