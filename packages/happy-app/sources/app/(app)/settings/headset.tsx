import React from 'react';
import { Linking } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Switch } from '@/components/Switch';
import {
    disableHeadsetVoice, enableHeadsetVoice, startHeadsetConversation, useHeadsetVoiceStatus, type HeadsetStem,
} from '@/headsetVoice/headsetVoice';
import { useHappyAction } from '@/hooks/useHappyAction';
import { Modal } from '@/modal';
import { useAllMachines, useLocalSetting } from '@/sync/storage';
import { t } from '@/text';
import { HappyError } from '@/utils/errors';
import { machineDisplayName } from '@/utils/machineUtils';

const STEMS: HeadsetStem[] = ['left', 'right'];

export default React.memo(function HeadsetVoiceSettingsScreen() {
    const { theme } = useUnistyles();
    const saved = useLocalSetting('headsetVoice');
    const status = useHeadsetVoiceStatus();
    // Computers without the voice service would only answer with an error.
    const machines = useAllMachines().filter((machine) => machine.metadata?.voiceControl === true);
    const [choice, setChoice] = React.useState<{ machineId: string; stem: HeadsetStem } | null>(null);
    const machineId = choice?.machineId ?? saved?.machineId ?? machines[0]?.id;
    const stem = choice?.stem ?? saved?.stem ?? 'right';

    const [applying, apply] = useHappyAction(async () => {
        if (!machineId) {
            Modal.alert(t('common.error'), t('headsetVoice.noComputer'));
            return;
        }
        const result = await enableHeadsetVoice(machineId, stem).catch((error: unknown) => {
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

    // A new computer or stem takes effect right away while voice is on.
    const enabled = saved !== null;
    React.useEffect(() => {
        if (enabled && choice) apply();
    }, [choice]);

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
                        <Switch value={enabled} onValueChange={(value) => (value ? apply() : disableHeadsetVoice())} />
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

            <ItemGroup title={t('headsetVoice.computer')}>
                {machines.length === 0 && <Item title={t('headsetVoice.noComputer')} showChevron={false} />}
                {machines.map((machine) => (
                    <Item
                        key={machine.id}
                        title={machineDisplayName(machine)}
                        rightElement={machine.id === machineId ? checkmark : undefined}
                        onPress={() => setChoice({ machineId: machine.id, stem })}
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
                        onPress={() => machineId && setChoice({ machineId, stem: option })}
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
