/**
 * Inline image that opens full screen on tap. Shared by encrypted chat
 * attachments and by images returned inside tool results.
 */
import * as React from 'react';
import { ActivityIndicator, Modal, Pressable, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

const MAX_ZOOM = 8;
const DOUBLE_TAP_ZOOM = 2.5;

/**
 * Full-screen image with pinch zoom (around the fingers), drag to pan while
 * zoomed, and double tap to toggle zoom. Pan stops at the image edges.
 */
function ZoomableImage(props: { uri: string }) {
    const width = useSharedValue(1);
    const height = useSharedValue(1);
    const scale = useSharedValue(1);
    const x = useSharedValue(0);
    const y = useSharedValue(0);
    const start = useSharedValue({ scale: 1, x: 0, y: 0 });

    const clampPosition = (nextScale: number, nextX: number, nextY: number) => {
        'worklet';
        const maxX = (width.value * (nextScale - 1)) / 2;
        const maxY = (height.value * (nextScale - 1)) / 2;
        return {
            x: Math.min(maxX, Math.max(-maxX, nextX)),
            y: Math.min(maxY, Math.max(-maxY, nextY)),
        };
    };

    // Zoom so the point under (focalX, focalY) stays under the fingers.
    const zoomTo = (nextScale: number, focalX: number, focalY: number, from: { scale: number; x: number; y: number }) => {
        'worklet';
        const clamped = Math.min(MAX_ZOOM, Math.max(1, nextScale));
        const offsetX = focalX - width.value / 2;
        const offsetY = focalY - height.value / 2;
        const ratio = clamped / from.scale;
        return { scale: clamped, ...clampPosition(clamped, offsetX - (offsetX - from.x) * ratio, offsetY - (offsetY - from.y) * ratio) };
    };

    const remember = () => {
        'worklet';
        start.value = { scale: scale.value, x: x.value, y: y.value };
    };

    const pinch = Gesture.Pinch()
        .onStart(remember)
        .onUpdate((event) => {
            const next = zoomTo(start.value.scale * event.scale, event.focalX, event.focalY, start.value);
            scale.value = next.scale;
            x.value = next.x;
            y.value = next.y;
        })
        .onEnd(remember);

    const pan = Gesture.Pan()
        .averageTouches(true)
        .onStart(remember)
        .onUpdate((event) => {
            const next = clampPosition(scale.value, start.value.x + event.translationX, start.value.y + event.translationY);
            x.value = next.x;
            y.value = next.y;
        })
        .onEnd(remember);

    const doubleTap = Gesture.Tap()
        .numberOfTaps(2)
        .onEnd((event) => {
            const current = { scale: scale.value, x: x.value, y: y.value };
            const next = scale.value > 1.05
                ? { scale: 1, x: 0, y: 0 }
                : zoomTo(DOUBLE_TAP_ZOOM, event.x, event.y, current);
            scale.value = withTiming(next.scale);
            x.value = withTiming(next.x);
            y.value = withTiming(next.y);
            start.value = next;
        });

    const animatedStyle = useAnimatedStyle(() => ({
        transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }],
    }));

    return (
        <GestureDetector gesture={Gesture.Simultaneous(pinch, pan, doubleTap)}>
            <View
                style={styles.fill}
                onLayout={(event) => {
                    width.value = event.nativeEvent.layout.width;
                    height.value = event.nativeEvent.layout.height;
                }}
            >
                <Animated.View style={[styles.fill, animatedStyle]}>
                    <Image source={{ uri: props.uri }} style={styles.fill} contentFit="contain" />
                </Animated.View>
            </View>
        </GestureDetector>
    );
}

export const MAX_MEDIA_HEIGHT = 480;
const DEFAULT_IMAGE_ASPECT = 4 / 3;

export type ImagePreviewProps = {
    /** Null while the image is still loading. */
    uri: string | null;
    error?: string | null;
    /** Used in accessibility labels. */
    name: string;
    /** Shows a Save button in the full-screen view. */
    onSave?: () => void;
};

export function ImagePreview(props: ImagePreviewProps) {
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const { uri } = props;
    const [aspect, setAspect] = React.useState(DEFAULT_IMAGE_ASPECT);
    const [fullscreen, setFullscreen] = React.useState(false);
    const [frameWidth, setFrameWidth] = React.useState(0);
    // Explicit height: combining width 100%, aspectRatio and maxHeight makes
    // Yoga shrink the width for tall images and re-layout repeatedly (flicker).
    const frameHeight = frameWidth > 0 ? Math.min(frameWidth / aspect, MAX_MEDIA_HEIGHT) : 180;

    return (
        <>
            <Pressable onPress={() => uri && setFullscreen(true)} accessibilityLabel={`Open ${props.name}`}>
                <View
                    onLayout={(event) => {
                        const width = Math.round(event.nativeEvent.layout.width);
                        if (width !== frameWidth) setFrameWidth(width);
                    }}
                    style={[styles.frame, { height: frameHeight, backgroundColor: theme.colors.surfaceHigh }]}
                >
                    {uri ? (
                        <Image
                            source={{ uri }}
                            style={styles.fill}
                            contentFit="contain"
                            transition={150}
                            onLoad={(event) => {
                                const { width, height } = event.source;
                                if (width > 0 && height > 0) {
                                    const next = width / height;
                                    setAspect((prev) => (Math.abs(prev - next) < 0.001 ? prev : next));
                                }
                            }}
                        />
                    ) : (
                        <MediaStatus error={props.error ?? null} />
                    )}
                </View>
            </Pressable>
            <Modal visible={fullscreen} transparent statusBarTranslucent animationType="fade" onRequestClose={() => setFullscreen(false)}>
                <GestureHandlerRootView style={styles.viewer}>
                    {uri ? <ZoomableImage uri={uri} /> : null}
                    <View style={[styles.viewerBar, { top: insets.top + 8 }]}>
                        {props.onSave ? (
                            <Pressable onPress={props.onSave} hitSlop={12} style={styles.viewerButton} accessibilityLabel={`Save ${props.name}`}>
                                <Ionicons name="download-outline" size={22} color="#fff" />
                            </Pressable>
                        ) : null}
                        <Pressable onPress={() => setFullscreen(false)} hitSlop={12} style={styles.viewerButton} accessibilityLabel="Close">
                            <Ionicons name="close" size={24} color="#fff" />
                        </Pressable>
                    </View>
                </GestureHandlerRootView>
            </Modal>
        </>
    );
}

/** Spinner while media loads, or an error note once loading failed. */
export function MediaStatus(props: { error: string | null }) {
    const { theme } = useUnistyles();
    return (
        <View style={styles.status}>
            {props.error ? (
                <>
                    <Ionicons name="alert-circle-outline" size={20} color={theme.colors.textSecondary} />
                    <Text style={[styles.statusText, { color: theme.colors.textSecondary }]}>Could not load media</Text>
                </>
            ) : (
                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
            )}
        </View>
    );
}

const styles = StyleSheet.create(() => ({
    frame: {
        width: '100%',
        overflow: 'hidden',
    },
    fill: {
        width: '100%',
        height: '100%',
    },
    status: {
        flex: 1,
        minHeight: 180,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
    },
    statusText: {
        fontSize: 13,
    },
    viewer: {
        flex: 1,
        backgroundColor: '#000',
    },
    viewerBar: {
        position: 'absolute',
        right: 12,
        flexDirection: 'row',
        gap: 12,
    },
    viewerButton: {
        width: 40,
        height: 40,
        borderRadius: 20,
        backgroundColor: 'rgba(0,0,0,0.5)',
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
