/**
 * Inline card for an encrypted session attachment, with a Save action.
 * Images decode from a data URI and open full screen on tap; videos play from
 * a decrypted file through expo-video's native controls; audio gets a play
 * button through expo-audio; any other file shows only the footer. Save hands
 * the decrypted file to the share sheet (native) or a browser download (web).
 */
import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useAttachmentImage } from '@/hooks/useAttachmentImage';
import { ensureAttachmentFile, useAttachmentFile } from '@/hooks/useAttachmentFile';
import { saveAttachmentFile } from '@/utils/attachmentFile';
import { Modal as AppModal } from '@/modal';
import { formatBytes } from '@/utils/formatBytes';
import { ImagePreview, MAX_MEDIA_HEIGHT, MediaStatus } from './ImagePreview';

export type AttachmentMediaProps = {
    sessionId?: string;
    attachmentRef: string;
    name: string;
    mimeType: string;
    size?: number;
};

const DEFAULT_VIDEO_ASPECT = 16 / 9;

const FOOTER_ICONS = {
    image: 'image-outline',
    video: 'videocam-outline',
    audio: 'musical-notes-outline',
    file: 'document-outline',
} as const;

export const AttachmentMedia = React.memo((props: AttachmentMediaProps) => {
    const { theme } = useUnistyles();
    const kind = props.mimeType.startsWith('video/') ? 'video'
        : props.mimeType.startsWith('audio/') ? 'audio'
        : props.mimeType.startsWith('image/') ? 'image'
        : 'file';
    const [saving, setSaving] = React.useState(false);

    const save = React.useCallback(async () => {
        if (!props.sessionId || saving) return;
        setSaving(true);
        try {
            const uri = await ensureAttachmentFile(props.sessionId, props.attachmentRef, props.name, props.mimeType);
            const location = await saveAttachmentFile(uri, props.name, props.mimeType);
            if (location) AppModal.alert('Saved', `${props.name} saved to ${location}.`);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            // Closing the folder picker is not a failure.
            if (!/cancel/i.test(message)) AppModal.alert('Could not save file', message);
        } finally {
            setSaving(false);
        }
    }, [props.sessionId, props.attachmentRef, props.name, props.mimeType, saving]);

    return (
        <View style={[styles.card, { borderColor: theme.colors.divider }]}>
            {kind === 'video' ? <AttachmentVideo {...props} />
                : kind === 'image' ? <AttachmentImage {...props} onSave={save} />
                : kind === 'audio' ? <AttachmentAudio {...props} />
                : null}
            <View style={styles.footer}>
                <Ionicons name={FOOTER_ICONS[kind]} size={16} color={theme.colors.textSecondary} />
                <Text style={[styles.name, { color: theme.colors.text }]} numberOfLines={1}>{props.name}</Text>
                {typeof props.size === 'number' ? (
                    <Text style={[styles.size, { color: theme.colors.textSecondary }]}>{formatBytes(props.size)}</Text>
                ) : null}
                <Pressable
                    onPress={save}
                    disabled={saving || !props.sessionId}
                    hitSlop={8}
                    style={({ pressed }) => [styles.saveButton, { backgroundColor: theme.colors.surfaceHigh }, pressed && styles.pressed]}
                    accessibilityLabel={`Save ${props.name}`}
                >
                    {saving
                        ? <ActivityIndicator size="small" color={theme.colors.text} />
                        : <Ionicons name="download-outline" size={16} color={theme.colors.text} />}
                    <Text style={[styles.saveText, { color: theme.colors.text }]}>Save</Text>
                </Pressable>
            </View>
        </View>
    );
});

function AttachmentImage(props: AttachmentMediaProps & { onSave: () => void }) {
    const { uri, error } = useAttachmentImage(props.sessionId ?? '', props.sessionId ? props.attachmentRef : undefined);
    return <ImagePreview uri={uri} error={error} name={props.name} onSave={props.onSave} />;
}

function AttachmentVideo(props: AttachmentMediaProps) {
    const { theme } = useUnistyles();
    const { uri, error } = useAttachmentFile(props.sessionId, props.attachmentRef, props.name, props.mimeType);
    return (
        <View style={[styles.mediaFrame, styles.videoFrame, uri ? null : { backgroundColor: theme.colors.surfaceHigh }]}>
            {uri ? <VideoPlayer uri={uri} /> : <MediaStatus error={error} />}
        </View>
    );
}

function AttachmentAudio(props: AttachmentMediaProps) {
    const { theme } = useUnistyles();
    const { uri, error } = useAttachmentFile(props.sessionId, props.attachmentRef, props.name, props.mimeType);
    return (
        <View style={[styles.audioFrame, { backgroundColor: theme.colors.surfaceHigh }]}>
            {uri ? <AudioPlayer uri={uri} /> : <MediaStatus error={error} />}
        </View>
    );
}

function formatClock(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

// Mounted only once the decrypted file exists so the player gets a real source.
function AudioPlayer(props: { uri: string }) {
    const { theme } = useUnistyles();
    const player = useAudioPlayer(props.uri);
    const status = useAudioPlayerStatus(player);
    const [trackWidth, setTrackWidth] = React.useState(0);
    const progress = status.duration > 0 ? Math.min(1, status.currentTime / status.duration) : 0;

    const toggle = () => {
        if (status.playing) {
            player.pause();
            return;
        }
        // Restart from the top once the clip has played through.
        if (status.duration > 0 && status.currentTime >= status.duration - 0.25) player.seekTo(0);
        player.play();
    };

    return (
        <View style={styles.audioRow}>
            <Pressable
                onPress={toggle}
                disabled={!status.isLoaded}
                hitSlop={8}
                style={({ pressed }) => [styles.playButton, { backgroundColor: theme.colors.text }, pressed && styles.pressed]}
                accessibilityLabel={status.playing ? 'Pause' : 'Play'}
            >
                {status.isLoaded
                    ? <Ionicons name={status.playing ? 'pause' : 'play'} size={20} color={theme.colors.surface} style={status.playing ? null : styles.playIcon} />
                    : <ActivityIndicator size="small" color={theme.colors.surface} />}
            </Pressable>
            <Pressable
                style={styles.track}
                onLayout={(event) => setTrackWidth(event.nativeEvent.layout.width)}
                onPress={(event) => {
                    if (trackWidth > 0 && status.duration > 0) {
                        player.seekTo((event.nativeEvent.locationX / trackWidth) * status.duration);
                    }
                }}
                hitSlop={{ top: 12, bottom: 12 }}
                accessibilityLabel="Seek"
            >
                <View style={[styles.trackBar, { backgroundColor: theme.colors.divider }]}>
                    <View style={[styles.trackFill, { width: `${progress * 100}%`, backgroundColor: theme.colors.text }]} />
                </View>
            </Pressable>
            <Text style={[styles.clock, { color: theme.colors.textSecondary }]}>
                {`${formatClock(status.currentTime)} / ${formatClock(status.duration)}`}
            </Text>
        </View>
    );
}

// Mounted only once the decrypted file exists so the player gets a real source.
function VideoPlayer(props: { uri: string }) {
    const player = useVideoPlayer(props.uri);
    const [aspect, setAspect] = React.useState(DEFAULT_VIDEO_ASPECT);
    React.useEffect(() => {
        const subscription = player.addListener('sourceLoad', ({ availableVideoTracks }) => {
            const size = availableVideoTracks[0]?.size;
            if (size && size.width > 0 && size.height > 0) setAspect(size.width / size.height);
        });
        return () => subscription.remove();
    }, [player]);
    return (
        <VideoView
            player={player}
            style={[styles.video, { aspectRatio: aspect }]}
            contentFit="contain"
            nativeControls
            fullscreenOptions={{ enable: true }}
        />
    );
}

const styles = StyleSheet.create(() => ({
    card: {
        borderWidth: 1,
        borderRadius: 10,
        overflow: 'hidden',
        width: '100%',
        maxWidth: 560,
    },
    mediaFrame: {
        width: '100%',
        maxHeight: MAX_MEDIA_HEIGHT,
        overflow: 'hidden',
    },
    audioFrame: {
        minHeight: 64,
        justifyContent: 'center',
        paddingHorizontal: 12,
        paddingVertical: 12,
    },
    audioRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
    },
    playButton: {
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
    playIcon: {
        marginLeft: 3,
    },
    track: {
        flex: 1,
        paddingVertical: 10,
    },
    trackBar: {
        height: 4,
        borderRadius: 2,
        overflow: 'hidden',
    },
    trackFill: {
        height: '100%',
    },
    clock: {
        fontSize: 12,
        fontVariant: ['tabular-nums'],
    },
    videoFrame: {
        minHeight: 180,
        backgroundColor: '#000',
        justifyContent: 'center',
    },
    video: {
        width: '100%',
        maxHeight: MAX_MEDIA_HEIGHT,
    },
    footer: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
    },
    name: {
        flex: 1,
        fontSize: 13,
        fontWeight: '500',
    },
    size: {
        fontSize: 12,
    },
    saveButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
    },
    pressed: {
        opacity: 0.6,
    },
    saveText: {
        fontSize: 13,
        fontWeight: '600',
    },
}));
