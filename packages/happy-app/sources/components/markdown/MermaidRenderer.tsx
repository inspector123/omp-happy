import * as React from 'react';
import { View, Platform, Text, Pressable, Modal } from 'react-native';
import { WebView } from 'react-native-webview';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { buildPreviewHtml, buildViewerHtml } from './mermaidHtml';

// Style for Web platform
const webStyle: React.CSSProperties = {
    backgroundColor: '#1a1a1a',
    borderRadius: 8,
    padding: 16,
    overflow: 'hidden',
};

// Mermaid render component that works on all platforms
export const MermaidRenderer = React.memo((props: {
    content: string;
}) => {
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const [previewHeight, setPreviewHeight] = React.useState(120);
    const [expanded, setExpanded] = React.useState(false);
    const [svgContent, setSvgContent] = React.useState<string | null>(null);
    const [hasError, setHasError] = React.useState(false);

    const openViewer = React.useCallback(() => setExpanded(true), []);
    const closeViewer = React.useCallback(() => setExpanded(false), []);

    // Web platform renders the mermaid SVG inline, then the viewer shows the
    // same diagram inside an iframe so gestures stay identical to mobile.
    React.useEffect(() => {
        if (Platform.OS !== 'web') {
            return;
        }

        let isMounted = true;
        setHasError(false);

        const renderMermaid = async () => {
            try {
                const mermaidModule: any = await import('mermaid');
                const mermaid = mermaidModule.default || mermaidModule;

                if (mermaid.initialize) {
                    mermaid.initialize({
                        startOnLoad: false,
                        theme: 'dark'
                    });
                }

                if (mermaid.render) {
                    const { svg } = await mermaid.render(
                        `mermaid-${Date.now()}`,
                        props.content
                    );

                    if (isMounted) {
                        setSvgContent(svg);
                    }
                }
            } catch (error) {
                if (isMounted) {
                    console.warn(`[Mermaid] ${t('markdown.mermaidRenderFailed')}: ${error instanceof Error ? error.message : String(error)}`);
                    setHasError(true);
                }
            }
        };

        renderMermaid();

        return () => {
            isMounted = false;
        };
    }, [props.content]);

    const previewHtml = React.useMemo(
        () => buildPreviewHtml(props.content, theme.colors.surfaceHighest),
        [props.content, theme.colors.surfaceHighest]
    );

    const viewerHtml = React.useMemo(
        () => buildViewerHtml(props.content, theme.colors.surfaceHighest),
        [props.content, theme.colors.surfaceHighest]
    );

    const handleMessage = React.useCallback((event: any) => {
        let data: any;
        try {
            data = JSON.parse(event.nativeEvent.data);
        } catch {
            return;
        }

        if (!data || typeof data.type !== 'string') {
            return;
        }

        if (data.type === 'dimensions' && typeof data.height === 'number') {
            setPreviewHeight(Math.max(80, Math.round(data.height)));
        } else if (data.type === 'expand') {
            setExpanded(true);
        }
    }, []);

    const viewer = (
        <Modal
            visible={expanded}
            animationType="fade"
            onRequestClose={closeViewer}
            supportedOrientations={['portrait', 'landscape']}
            statusBarTranslucent
        >
            <View style={[style.viewer, { backgroundColor: theme.colors.surfaceHighest }]}>
                {Platform.OS === 'web' ? (
                    // @ts-ignore - Web only
                    <iframe
                        srcDoc={viewerHtml}
                        title={t('markdown.mermaidExpand')}
                        style={{ width: '100%', height: '100%', border: 'none', display: 'block', backgroundColor: theme.colors.surfaceHighest }}
                    />
                ) : (
                    <WebView
                        source={{ html: viewerHtml }}
                        style={style.viewerWebView}
                        scrollEnabled={false}
                        bounces={false}
                        setBuiltInZoomControls={false}
                        scalesPageToFit={false}
                        overScrollMode="never"
                        {...(Platform.OS === 'ios' ? { contentInsetAdjustmentBehavior: 'never' as const } : {})}
                    />
                )}
                {Platform.OS !== 'web' ? (
                    <Pressable
                        onPress={closeViewer}
                        style={[style.closeButton, {
                            top: insets.top + 12,
                            right: insets.right + 12,
                            backgroundColor: theme.colors.surfaceHigh,
                        }]}
                        accessibilityRole="button"
                        accessibilityLabel={t('markdown.mermaidClose')}
                        hitSlop={12}
                    >
                        <Ionicons name="close" size={22} color={theme.colors.text} />
                    </Pressable>
                ) : null}
            </View>
        </Modal>
    );

    if (Platform.OS === 'web') {
        if (hasError) {
            return (
                <View style={[style.container, style.errorContainer]}>
                    <View style={style.errorContent}>
                        <Text style={style.errorText}>Mermaid diagram syntax error</Text>
                        <View style={style.codeBlock}>
                            <Text style={style.codeText}>{props.content}</Text>
                        </View>
                    </View>
                </View>
            );
        }

        if (!svgContent) {
            return (
                <View style={[style.container, style.loadingContainer]}>
                    <View style={style.loadingPlaceholder} />
                </View>
            );
        }

        return (
            <>
                <View style={style.container}>
                    <Pressable
                        onPress={openViewer}
                        accessibilityRole="button"
                        accessibilityLabel={t('markdown.mermaidExpand')}
                    >
                        {/* @ts-ignore - Web only */}
                        <div
                            style={webStyle}
                            dangerouslySetInnerHTML={{ __html: svgContent }}
                        />
                        <View style={style.expandBadge}>
                            <Ionicons name="expand-outline" size={14} color={theme.colors.textSecondary} />
                        </View>
                    </Pressable>
                </View>
                {viewer}
            </>
        );
    }

    return (
        <>
            <View style={style.container}>
                <View style={[style.innerContainer, { height: previewHeight }]}>
                    <WebView
                        source={{ html: previewHtml }}
                        style={{ flex: 1 }}
                        scrollEnabled={false}
                        bounces={false}
                        setBuiltInZoomControls={false}
                        scalesPageToFit={false}
                        overScrollMode="never"
                        onMessage={handleMessage}
                        {...(Platform.OS === 'ios' ? { contentInsetAdjustmentBehavior: 'never' as const } : {})}
                    />
                </View>
                <View pointerEvents="none" style={style.expandBadge}>
                    <Ionicons name="expand-outline" size={14} color={theme.colors.textSecondary} />
                </View>
            </View>
            {viewer}
        </>
    );
});

const style = StyleSheet.create((theme) => ({
    container: {
        marginVertical: 8,
        width: '100%',
    },
    innerContainer: {
        width: '100%',
        backgroundColor: theme.colors.surfaceHighest,
        borderRadius: 8,
        overflow: 'hidden',
    },
    expandBadge: {
        position: 'absolute',
        top: 6,
        right: 6,
        width: 26,
        height: 26,
        borderRadius: 13,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surfaceHigh,
        opacity: 0.9,
    },
    viewer: {
        flex: 1,
    },
    viewerWebView: {
        flex: 1,
        backgroundColor: 'transparent',
    },
    closeButton: {
        position: 'absolute',
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
    loadingContainer: {
        justifyContent: 'center',
        alignItems: 'center',
        height: 100,
    },
    loadingPlaceholder: {
        width: 200,
        height: 20,
        backgroundColor: theme.colors.divider,
        borderRadius: 4,
    },
    errorContainer: {
        backgroundColor: theme.colors.surfaceHighest,
        borderRadius: 8,
        padding: 16,
    },
    errorContent: {
        flexDirection: 'column',
        gap: 12,
    },
    errorText: {
        ...Typography.default('semiBold'),
        color: theme.colors.text,
        fontSize: 16,
    },
    codeBlock: {
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 4,
        padding: 12,
    },
    codeText: {
        ...Typography.mono(),
        color: theme.colors.text,
        fontSize: 14,
        lineHeight: 20,
    },
}));
