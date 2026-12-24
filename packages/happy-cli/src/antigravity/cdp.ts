/**
 * Minimal Chrome DevTools Protocol client over one browser-level WebSocket.
 * Page and iframe targets are reached through flattened sessions
 * (`Target.createTarget` + `Target.attachToTarget` / `Target.setAutoAttach`
 * with `flatten: true`), so one socket serves the whole browser.
 */

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type CdpEventHandler = (params: Record<string, unknown>, sessionId: string | undefined) => void;

const DEFAULT_TIMEOUT_MS = 30_000;

export class CdpClosedError extends Error {}

export class Cdp {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly handlers = new Map<string, Set<CdpEventHandler>>();
  private closed = false;
  private readonly closeHandlers: Array<() => void> = [];

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => this.handleMessage(String(event.data)));
    ws.addEventListener('close', () => this.markClosed());
    ws.addEventListener('error', () => this.markClosed());
  }

  /** Connects to the browser endpoint behind `httpBase` (`http://host:port`, read from `/json/version`). */
  static async connect(httpBase: string): Promise<Cdp> {
    const response = await fetch(`${httpBase}/json/version`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) {
      throw new Error(`CDP /json/version returned HTTP ${response.status}`);
    }
    const version: unknown = await response.json();
    const url = version && typeof version === 'object' && 'webSocketDebuggerUrl' in version ? version.webSocketDebuggerUrl : undefined;
    if (typeof url !== 'string') {
      throw new Error('CDP /json/version has no webSocketDebuggerUrl');
    }
    const ws = new WebSocket(url);
    const opened = Promise.withResolvers<void>();
    const timer = setTimeout(() => opened.reject(new Error('CDP WebSocket connect timeout')), 10_000);
    ws.addEventListener('open', () => opened.resolve(), { once: true });
    ws.addEventListener('error', () => opened.reject(new Error('CDP WebSocket connect failed')), { once: true });
    try {
      await opened.promise;
    } finally {
      clearTimeout(timer);
    }
    return new Cdp(ws);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Sends a command; the caller states the result shape it expects from the CDP method. */
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this.closed) {
      return Promise.reject(new CdpClosedError('CDP connection is closed'));
    }
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    this.pending.set(id, { resolve, reject, timer });
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    // CDP results are protocol-defined per method; the caller names the shape.
    return promise as Promise<T>;
  }

  on(method: string, handler: CdpEventHandler): () => void {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  onClose(handler: () => void): void {
    if (this.closed) handler();
    else this.closeHandlers.push(handler);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // The socket is already gone.
    }
    this.markClosed();
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CdpClosedError('CDP connection closed'));
    }
    this.pending.clear();
    for (const handler of this.closeHandlers.splice(0)) handler();
  }

  private handleMessage(raw: string): void {
    let message: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string }; sessionId?: string };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? 'CDP error'));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) {
      for (const handler of this.handlers.get(message.method) ?? []) {
        handler(message.params ?? {}, message.sessionId);
      }
    }
  }
}
