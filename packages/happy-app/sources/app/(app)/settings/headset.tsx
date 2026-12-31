import React from 'react';
import { Linking } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Switch } from '@/components/Switch';
import {
    disableHeadsetVoice, enableHeadsetVoice, getAlwaysPhoneMicrophone, getHeadsetVoice, getSpeechRatePercent, hasVoiceControl, HEADSET_VOICES,
    loadDescribedVoices, setAlwaysPhoneMicrophone, setHeadsetVoice, setSpeechRatePercent, startHeadsetConversation, useHeadsetVoiceStatus,
    type HeadsetStem, type HeadsetVoiceOption,
} from '@/headsetVoice/headsetVoice';
import { useHappyAction } from '@/hooks/useHappyAction';
import { Modal } from '@/modal';
import { useAllMachines, useLocalSetting } from '@/sync/storage';
import { t } from '@/text';
import { HappyError } from '@/utils/errors';
import { machineAccount, machineDisplayName } from '@/utils/machineUtils';

const STEMS: HeadsetStem[] = ['left', 'right'];
const SPEECH_RATE_PERCENTS = [75, 100, 125, 150, 175];

export default React.memo(function HeadsetVoiceSettingsScreen() {
    const { theme } = useUnistyles();
    const saved = useLocalSetting('headsetVoice');
    const status = useHeadsetVoiceStatus();
    const machines = useAllMachines().filter(hasVoiceControl);
    const [speechRate, setSpeechRate] = React.useState(getSpeechRatePercent);
    const [voice, setVoice] = React.useState(getHeadsetVoice);
    const [phoneMicrophone, setPhoneMicrophone] = React.useState(getAlwaysPhoneMicrophone);
    const enabled = saved !== null;
    // Used while voice is off. Afterwards the service knows the current computer.
    const [draft, setDraft] = React.useState<{ machineId?: string; stem?: HeadsetStem }>({});
    const machineId = saved ? status?.computer ?? saved.machineId : draft.machineId ?? machines[0]?.id;
    const stem = saved?.stem ?? draft.stem ?? 'right';
    const current = machines.find((machine) => machine.id === machineId);
    const currentId = current?.id;

    const [describedVoices, setDescribedVoices] = React.useState<HeadsetVoiceOption[]>([]);
    React.useEffect(() => {
        if (!current) return;
        let cancelled = false;
        loadDescribedVoices(current).then(
            (voices) => { if (!cancelled) setDescribedVoices(voices); },
            (error: unknown) => console.warn('[headset voice] Could not load the voices', error),
        );
        return () => { cancelled = true; };
    }, [currentId]);

    const target = React.useRef({ machineId, stem });
    const [applying, apply] = useHappyAction(async () => {
        const machine = machines.find(({ id }) => id === target.current.machineId);
        if (!machine) {
            Modal.alert(t('common.error'), t('headsetVoice.noComputer'));
            return;
        }
        const result = await enableHeadsetVoice(machine, target.current.stem).catch((error: unknown) => {
            console.error('[headset voice] Could not turn on', error);
            throw new HappyError(t('headsetVoice.setupFailed'), true);
        });
        if (result === 'permission-denied') {
            Modal.alert(t('headsetVoice.title'), t('headsetVoice.permissionNeeded'), [
                { text: t('common.cancel'), style: 'cancel' },
                { text: t('headsetVoice.openSettings'), onPress: () => void Linking.openSettings() },
            ]);
        } else if (result === 'enabled-without-transcription') {
            Modal.alert(t('headsetVoice.title'), t('headsetVoice.noTranscription'));
        }
    });

    /** Takes effect right away while voice is on. */
    const choose = (change: { machineId?: string; stem?: HeadsetStem }): void => {
        setDraft((previous) => ({ ...previous, ...change }));
        target.current = { machineId, stem, ...change };
        if (enabled) apply();
    };

    const airPods = status?.airPods ?? 'disconnected';
    const checkmark = <Ionicons name="checkmark" size={20} color={theme.colors.header.tint} />;
    return (
        <ItemList style={{ paddingTop: 0 }}>
            <ItemGroup footer={t('headsetVoice.footer')}>
                <Item
                    title={t('headsetVoice.enable')}
                    icon={<Ionicons name="headset-outline" size={29} color="#34C759" />}
                    loading={applying}
                    rightElement={
                        <Switch
                            value={enabled}
                            onValueChange={(value) => {
                                if (!value) return disableHeadsetVoice();
                                target.current = { machineId, stem };
                                apply();
                            }}
                        />
                    }
                    showChevron={false}
                />
                {enabled && (
                    <Item
                        title={t('headsetVoice.tryIt')}
                        icon={<Ionicons name="mic-outline" size={29} color="#007AFF" />}
                        disabled={!status?.microphone}
                        onPress={startHeadsetConversation}
                    />
                )}
            </ItemGroup>

            <ItemGroup title={enabled && current ? t('headsetVoice.currentlyOn', { name: machineDisplayName(current) }) : t('headsetVoice.computer')}>
                {machines.length === 0 && <Item title={t('headsetVoice.noComputer')} showChevron={false} />}
                {machines.map((machine) => (
                    <Item
                        key={machine.id}
                        title={machineDisplayName(machine)}
                        subtitle={machineAccount(machine)}
                        rightElement={machine.id === machineId ? checkmark : undefined}
                        onPress={() => choose({ machineId: machine.id })}
                        showChevron={false}
                    />
                ))}
            </ItemGroup>

            <ItemGroup title={t('headsetVoice.stem')} footer={t('headsetVoice.stemFooter')}>
                {STEMS.map((option) => (
                    <Item
                        key={option}
                        title={option === 'left' ? t('headsetVoice.left') : t('headsetVoice.right')}
                        rightElement={option === stem ? checkmark : undefined}
                        onPress={() => choose({ stem: option })}
                        showChevron={false}
                    />
                ))}
            </ItemGroup>

            <ItemGroup title={t('headsetVoice.microphone')} footer={t('headsetVoice.phoneMicrophoneFooter')}>
                <Item
                    title={t('headsetVoice.phoneMicrophone')}
                    rightElement={
                        <Switch
                            value={phoneMicrophone}
                            onValueChange={(value) => {
                                setAlwaysPhoneMicrophone(value);
                                setPhoneMicrophone(value);
                            }}
                        />
                    }
                    showChevron={false}
                />
            </ItemGroup>

            <ItemGroup title={t('headsetVoice.voice')} footer={t('headsetVoice.voiceFooter')}>
                {[...describedVoices, ...HEADSET_VOICES, { id: '', name: t('headsetVoice.phoneVoice') }].map((option) => (
                    <Item
                        key={option.id}
                        title={option.name}
                        rightElement={option.id === voice ? checkmark : undefined}
                        onPress={() => {
                            setHeadsetVoice(option);
                            setVoice(option.id);
                        }}
                        showChevron={false}
                    />
                ))}
            </ItemGroup>

            <ItemGroup title={t('headsetVoice.speed')}>
                {SPEECH_RATE_PERCENTS.map((percent) => (
                    <Item
                        key={percent}
                        title={`${percent / 100}×`}
                        rightElement={percent === speechRate ? checkmark : undefined}
                        onPress={() => {
                            setSpeechRatePercent(percent);
                            setSpeechRate(percent);
                        }}
                        showChevron={false}
                    />
                ))}
            </ItemGroup>

            {enabled && status && (
                <ItemGroup title={t('headsetVoice.status')} footer={status.lastError ?? status.airPodsError ?? undefined}>
                    <Item
                        title="AirPods"
                        detail={airPods === 'connected' ? t('headsetVoice.connected') : airPods === 'connecting' ? t('headsetVoice.connecting') : t('headsetVoice.notConnected')}
                        showChevron={false}
                    />
                    <Item
                        title={t('headsetVoice.microphone')}
                        detail={status.microphone ? t('headsetVoice.ready') : t('headsetVoice.off')}
                        showChevron={false}
                    />
                    <Item
                        title={t('headsetVoice.computer')}
                        detail={status.workstation === 'connected' ? t('headsetVoice.connected') : t('headsetVoice.notConnected')}
                        showChevron={false}
                    />
                </ItemGroup>
            )}
        </ItemList>
    );
});
