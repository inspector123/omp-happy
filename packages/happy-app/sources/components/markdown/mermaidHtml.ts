/**
 * Pure HTML builders for the mermaid preview and the fullscreen viewer.
 *
 * Kept free of React Native imports so the HTML can be loaded in a plain
 * browser (and exercised by tests) without bundling the app.
 */

const MERMAID_CDN = 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js';

// Inline preview. It reports its height to React Native and asks to open the
// fullscreen viewer when tapped. Diagram rendering is fit-to-width here; the
// viewer is where zooming and panning happen.
export function buildPreviewHtml(content: string, background: string): string {
    const payload = JSON.stringify(content).replace(/</g, '\\u003c');
    return `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
            <script src="${MERMAID_CDN}"></script>
            <style>
                html, body {
                    margin: 0;
                    padding: 0;
                    min-height: 120px;
                    background-color: ${background};
                }
                body {
                    padding: 16px;
                    display: flex;
                    align-items: center;
                    box-sizing: border-box;
                    -webkit-user-select: none;
                    user-select: none;
                    -webkit-tap-highlight-color: transparent;
                    cursor: pointer;
                }
                #mermaid-container {
                    display: flex;
                    justify-content: center;
                    align-items: center;
                    width: 100%;
                }
                #mermaid-container svg {
                    max-width: 100%;
                    height: auto;
                }
                .error {
                    color: #ff6b6b;
                    font-family: monospace;
                    font-size: 13px;
                    white-space: pre-wrap;
                }
            </style>
        </head>
        <body>
            <div id="mermaid-container"></div>
            <script>
                (function() {
                    const content = ${payload};
                    const container = document.getElementById('mermaid-container');
                    let multiTouch = false;

                    function post(message) {
                        if (window.ReactNativeWebView) {
                            window.ReactNativeWebView.postMessage(JSON.stringify(message));
                        }
                    }

                    function reportHeight() {
                        const height = Math.ceil(document.body.getBoundingClientRect().height);
                        if (height > 0) {
                            post({ type: 'dimensions', height: height });
                        }
                    }

                    document.addEventListener('touchstart', function(event) {
                        if (event.touches.length > 1) {
                            multiTouch = true;
                        }
                    }, true);

                    document.addEventListener('touchend', function() {
                        setTimeout(function() { multiTouch = false; }, 400);
                    }, true);

                    document.addEventListener('click', function() {
                        if (multiTouch) {
                            return;
                        }
                        post({ type: 'expand' });
                    });

                    (async function() {
                        try {
                            mermaid.initialize({
                                startOnLoad: false,
                                theme: 'dark'
                            });

                            const { svg } = await mermaid.render('mermaid-preview', content);
                            container.innerHTML = svg;
                            reportHeight();
                            if (document.fonts && document.fonts.ready) {
                                document.fonts.ready.then(reportHeight);
                            }
                        } catch (error) {
                            container.innerHTML = '<div class="error">Diagram error: ' +
                                (error.message || String(error)).replace(/</g, '&lt;').replace(/>/g, '&gt;') +
                                '</div>';
                            reportHeight();
                        }
                    })();

                    window.addEventListener('resize', reportHeight);
                })();
            </script>
        </body>
        </html>
    `;
}

// Fullscreen viewer. Pinch to zoom, drag to pan, double tap to toggle zoom.
// All gestures are implemented here because a plain WebView cannot pan after
// the user zooms it in.
export function buildViewerHtml(content: string, background: string): string {
    const payload = JSON.stringify(content).replace(/</g, '\\u003c');
    return `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
            <script src="${MERMAID_CDN}"></script>
            <style>
                html, body {
                    margin: 0;
                    padding: 0;
                    width: 100%;
                    height: 100%;
                    overflow: hidden;
                    background-color: ${background};
                }
                body {
                    -webkit-user-select: none;
                    user-select: none;
                    -webkit-tap-highlight-color: transparent;
                    touch-action: none;
                    overscroll-behavior: none;
                }
                #viewport {
                    position: fixed;
                    top: 0;
                    left: 0;
                    right: 0;
                    bottom: 0;
                    overflow: hidden;
                    touch-action: none;
                }
                #stage {
                    position: absolute;
                    top: 0;
                    left: 0;
                    transform-origin: 0 0;
                    will-change: transform;
                }
                #stage svg {
                    display: block;
                    max-width: none !important;
                    max-height: none !important;
                }
                .error {
                    color: #ff6b6b;
                    font-family: monospace;
                    font-size: 13px;
                    line-height: 18px;
                    white-space: pre-wrap;
                    padding: 16px;
                }
            </style>
        </head>
        <body>
            <div id="viewport"><div id="stage"></div></div>
            <script>
                (function() {
                    const content = ${payload};
                    const viewport = document.getElementById('viewport');
                    const stage = document.getElementById('stage');
                    const MIN_SCALE = 0.2;
                    const MAX_SCALE = 8;
                    const DOUBLE_TAP_ZOOM = 2.5;

                    let baseWidth = 0;
                    let baseHeight = 0;
                    let scale = 1;
                    let translateX = 0;
                    let translateY = 0;

                    function applyTransform() {
                        stage.style.transform =
                            'translate(' + translateX + 'px, ' + translateY + 'px) scale(' + scale + ')';
                    }

                    function clampPan() {
                        const width = viewport.clientWidth;
                        const height = viewport.clientHeight;
                        const scaledWidth = baseWidth * scale;
                        const scaledHeight = baseHeight * scale;

                        if (scaledWidth <= width) {
                            translateX = (width - scaledWidth) / 2;
                        } else {
                            translateX = Math.min(0, Math.max(width - scaledWidth, translateX));
                        }

                        if (scaledHeight <= height) {
                            translateY = (height - scaledHeight) / 2;
                        } else {
                            translateY = Math.min(0, Math.max(height - scaledHeight, translateY));
                        }
                    }

                    function fit() {
                        const width = viewport.clientWidth;
                        const height = viewport.clientHeight;
                        const padding = 24;
                        const nextScale = Math.min(
                            (width - padding * 2) / baseWidth,
                            (height - padding * 2) / baseHeight,
                            1
                        );
                        scale = isFinite(nextScale) && nextScale > 0 ? nextScale : 1;
                        translateX = (width - baseWidth * scale) / 2;
                        translateY = (height - baseHeight * scale) / 2;
                        applyTransform();
                    }

                    function zoomAt(pointX, pointY, nextScale) {
                        const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale));
                        const diagramX = (pointX - translateX) / scale;
                        const diagramY = (pointY - translateY) / scale;
                        scale = clamped;
                        translateX = pointX - diagramX * scale;
                        translateY = pointY - diagramY * scale;
                        clampPan();
                        applyTransform();
                    }

                    function distance(a, b) {
                        return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
                    }

                    function midpoint(a, b) {
                        return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
                    }

                    let panStart = null;
                    let pinchStart = null;
                    let moved = false;
                    let lastTapAt = 0;

                    viewport.addEventListener('touchstart', function(event) {
                        if (event.touches.length === 1) {
                            panStart = {
                                x: event.touches[0].clientX,
                                y: event.touches[0].clientY,
                                translateX: translateX,
                                translateY: translateY,
                                at: Date.now()
                            };
                            pinchStart = null;
                            moved = false;
                        } else if (event.touches.length >= 2) {
                            const a = event.touches[0];
                            const b = event.touches[1];
                            panStart = null;
                            pinchStart = {
                                distance: distance(a, b),
                                scale: scale,
                                translateX: translateX,
                                translateY: translateY,
                                midpoint: midpoint(a, b)
                            };
                            moved = true;
                        }
                        event.preventDefault();
                    }, { passive: false });

                    viewport.addEventListener('touchmove', function(event) {
                        if (event.touches.length === 1 && panStart) {
                            const deltaX = event.touches[0].clientX - panStart.x;
                            const deltaY = event.touches[0].clientY - panStart.y;
                            if (Math.abs(deltaX) > 6 || Math.abs(deltaY) > 6) {
                                moved = true;
                            }
                            translateX = panStart.translateX + deltaX;
                            translateY = panStart.translateY + deltaY;
                            clampPan();
                            applyTransform();
                        } else if (event.touches.length >= 2 && pinchStart) {
                            const a = event.touches[0];
                            const b = event.touches[1];
                            const ratio = pinchStart.distance > 0 ? distance(a, b) / pinchStart.distance : 1;
                            const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, pinchStart.scale * ratio));
                            const diagramX = (pinchStart.midpoint.x - pinchStart.translateX) / pinchStart.scale;
                            const diagramY = (pinchStart.midpoint.y - pinchStart.translateY) / pinchStart.scale;
                            const currentMidpoint = midpoint(a, b);
                            scale = nextScale;
                            translateX = currentMidpoint.x - diagramX * scale;
                            translateY = currentMidpoint.y - diagramY * scale;
                            clampPan();
                            applyTransform();
                        }
                        event.preventDefault();
                    }, { passive: false });

                    viewport.addEventListener('touchend', function(event) {
                        if (event.touches.length === 0) {
                            const tapCandidate = panStart;
                            if (tapCandidate && !moved && Date.now() - tapCandidate.at < 300) {
                                const now = Date.now();
                                if (now - lastTapAt < 320) {
                                    if (scale > 1.05) {
                                        fit();
                                    } else {
                                        zoomAt(tapCandidate.x, tapCandidate.y, DOUBLE_TAP_ZOOM);
                                    }
                                    lastTapAt = 0;
                                } else {
                                    lastTapAt = now;
                                }
                            }
                            panStart = null;
                            pinchStart = null;
                            moved = false;
                        } else if (event.touches.length === 1) {
                            const touch = event.touches[0];
                            panStart = {
                                x: touch.clientX,
                                y: touch.clientY,
                                translateX: translateX,
                                translateY: translateY,
                                at: Date.now()
                            };
                            pinchStart = null;
                            moved = true;
                        }
                        event.preventDefault();
                    }, { passive: false });

                    // Desktop web: wheel zoom and mouse drag
                    viewport.addEventListener('wheel', function(event) {
                        event.preventDefault();
                        zoomAt(event.clientX, event.clientY, scale * Math.exp(-event.deltaY * 0.002));
                    }, { passive: false });

                    let mouseStart = null;
                    viewport.addEventListener('mousedown', function(event) {
                        mouseStart = {
                            x: event.clientX,
                            y: event.clientY,
                            translateX: translateX,
                            translateY: translateY
                        };
                        event.preventDefault();
                    });
                    window.addEventListener('mousemove', function(event) {
                        if (!mouseStart) {
                            return;
                        }
                        translateX = mouseStart.translateX + (event.clientX - mouseStart.x);
                        translateY = mouseStart.translateY + (event.clientY - mouseStart.y);
                        clampPan();
                        applyTransform();
                    });
                    window.addEventListener('mouseup', function() {
                        mouseStart = null;
                    });

                    window.addEventListener('resize', function() {
                        if (baseWidth > 0 && baseHeight > 0) {
                            fit();
                        }
                    });

                    (async function() {
                        try {
                            mermaid.initialize({
                                startOnLoad: false,
                                theme: 'dark'
                            });

                            const { svg } = await mermaid.render('mermaid-viewer', content);
                            stage.innerHTML = svg;

                            const element = stage.querySelector('svg');
                            if (!element) {
                                throw new Error('Diagram produced no SVG');
                            }

                            const viewBox = element.viewBox && element.viewBox.baseVal;
                            if (viewBox && viewBox.width > 0 && viewBox.height > 0) {
                                baseWidth = viewBox.width;
                                baseHeight = viewBox.height;
                            } else {
                                const rect = element.getBoundingClientRect();
                                baseWidth = rect.width || 1;
                                baseHeight = rect.height || 1;
                            }

                            element.setAttribute('width', String(baseWidth));
                            element.setAttribute('height', String(baseHeight));
                            element.style.width = baseWidth + 'px';
                            element.style.height = baseHeight + 'px';
                            element.style.maxWidth = 'none';
                            element.style.maxHeight = 'none';

                            fit();
                        } catch (error) {
                            viewport.innerHTML = '<div class="error">Diagram error: ' +
                                (error.message || String(error)).replace(/</g, '&lt;').replace(/>/g, '&gt;') +
                                '</div>';
                        }
                    })();
                })();
            </script>
        </body>
        </html>
    `;
}

