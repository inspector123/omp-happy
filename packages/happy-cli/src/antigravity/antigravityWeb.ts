/**
 * Drives one Antigravity conversation through the antigravity.google.com web UI
 * in a real browser tab over CDP, the same way a person uses it: open the remote
 * instance page, pick the conversation in the sidebar, type into the message box,
 * press send, press cancel, and read what the page shows.
 *
 * The tab is a background tab in the configured browser (the Roxy "Gmail" profile
 * on this workstation, signed in to the Antigravity account). Every step is
 * re-checked on each call, so a closed tab, a reloaded page, a restarted browser or
 * a restarted Antigravity instance is repaired without user action.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { delay as sleep } from '@/utils/time';
import { Cdp } from './cdp';
import { PAGE_SCRIPT } from './pageScript';

const SITE = 'https://antigravity.google.com/';
const FRAME_HOST = 'antigravity.static.usercontent.goog';

export type WebItem =
  /** `id` is the page's data-step-index of an agent or system segment (stable across renders). */
  | { kind: 'user' | 'agent' | 'system' | 'progress'; text: string; id?: string }
  /** A tool step row; `id` is the page's data-step-index, `verb` reads "Ran", "Running", "Analyzed"… */
  | { kind: 'step'; id: string; verb: string; text: string };

/** The text may have reached Antigravity; sending it again could duplicate it. */
export class SendNotConfirmedError extends Error {}

/** Letters and digits only, lower-cased: compares a typed message with how the page shows it back. */
export function looseText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export type WebSnapshot = {
  rows: Array<{ id: string; title: string; selected: boolean }>;
  sidebarReady: boolean;
  running: boolean;
  /** Texts waiting in the page's "Queued Messages" card. */
  queued: string[];
  hasInput: boolean;
  olderLabel: string;
  buttons: string[];
  items: WebItem[];
  /** The page shows "Lost connection to the remote instance". */
  connectionLost: boolean;
};

export type WebInstance = { id: string; name: string; version: string; online: boolean };

/** Where the driver keeps what it learned, so a restart goes straight back to the same tab and conversation. */
export type WebState = {
  tabTargetId?: string;
  instanceId?: string;
  instanceName?: string;
  cascadeId?: string;
  conversationTitle?: string;
};

export type AntigravityWebOptions = {
  /** File holding the browser's CDP port (Roxy rewrites it on every launch). */
  cdpPortFile: string;
  /** Shell command that starts the browser when its CDP port does not answer. */
  ensureBrowserCommand?: string;
  /** Instance name to look in first (for example `amd-hollow-orbit`). */
  preferredInstance?: string;
  /** Conversation title (or cascade id) to drive. */
  conversation: string;
  state: WebState;
  onStateChange: () => void;
  log: (message: string) => void;
};

export class AntigravityWeb {
  private cdp: Cdp | null = null;
  private pageSession: string | null = null;
  private frameSession: string | null = null;
  /** Every iframe session attached under the tab; the UI frame is one of them. */
  private readonly childFrames = new Set<string>();

  constructor(private readonly opts: AntigravityWebOptions) {}

  get conversationLabel(): string {
    const { instanceName, conversationTitle } = this.opts.state;
    return `${conversationTitle ?? this.opts.conversation} on ${instanceName ?? 'unknown instance'}`;
  }

  /** Brings the tab to the conversation, repairing whatever is missing. */
  async ensureReady(): Promise<void> {
    await this.ensureBrowser();
    await this.ensureTab();
    await this.ensureConversation();
  }

  async snapshot(): Promise<WebSnapshot> {
    return this.bridge<WebSnapshot>('snapshot()');
  }

  /** Loads every older message; the page shows only the newest turns at first. */
  async loadAllOlder(): Promise<void> {
    for (let i = 0; i < 60; i++) {
      const snap = await this.snapshot();
      if (!snap.olderLabel || snap.olderLabel.startsWith('No more')) return;
      await this.bridge('loadOlder()');
      await sleep(1_000);
    }
  }

  /**
   * Types `text` into the message box and presses send, once. Resolves when the page
   * shows the message in the conversation or in its "Queued Messages" card. The text
   * is never typed a second time; a retry only presses send again while the box still
   * holds it, so a slow page cannot produce a duplicate message.
   */
  async send(text: string): Promise<void> {
    const wanted = looseText(text);
    // The view re-renders after a send and can drop older turns, so the confirmation is the
    // newest user message reading as ours, not a higher count of user messages.
    const lastUser = (snap: WebSnapshot) => [...snap.items].reverse().find((item) => item.kind === 'user');
    const before = await this.snapshot();
    const lastUserBefore = lastUser(before);
    const alreadyLast = lastUserBefore !== undefined && looseText(lastUserBefore.text) === wanted;
    const current = await this.bridge<string | null>('inputText()');
    if (current === null) throw new Error('The message box is not on the page');
    if (current.trim() && looseText(current) !== wanted) {
      throw new Error('The message box already holds other text');
    }
    if (!current.trim()) {
      await this.clickAt(await this.bridge<[number, number] | null>('inputCenter()'), 'message box');
      await this.frameCall('Input.insertText', { text });
      await sleep(300);
      const typed = await this.bridge<string | null>('inputText()');
      if (!typed || looseText(typed) !== wanted) {
        // Remove what was typed so the next try starts from an empty box.
        await this.clickAt(await this.bridge<[number, number] | null>('inputCenter()'), 'message box');
        await this.frameCall('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
        await this.frameCall('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
        await this.frameCall('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        await this.frameCall('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        throw new Error('The text did not reach the message box');
      }
    }
    for (let press = 1; press <= 2; press++) {
      let sendAt: [number, number] | null = null;
      for (let i = 0; i < 20 && !sendAt; i++) {
        sendAt = await this.bridge<[number, number] | null>('sendCenter()');
        if (!sendAt) await sleep(250);
      }
      await this.clickAt(sendAt, 'send button');
      for (let i = 0; i < 40; i++) {
        await sleep(500);
        const snap = await this.snapshot();
        const newest = lastUser(snap);
        if (!alreadyLast && newest && looseText(newest.text) === wanted) return;
        // Sends happen only while the agent is idle, so a running agent took the message.
        if (snap.running) return;
        if (snap.queued.some((queued) => looseText(queued) === wanted)) return;
      }
      const left = await this.bridge<string | null>('inputText()');
      if (!left || looseText(left) !== wanted) {
        throw new SendNotConfirmedError('The message left the box but did not appear on the page');
      }
      this.opts.log(`Send press ${press} left the message in the box`);
    }
    // The text is still in the box, so a later call presses send again without retyping it.
    throw new Error('Antigravity did not accept the message; it is still in the message box');
  }

  async cancel(): Promise<boolean> {
    const at = await this.bridge<[number, number] | null>('cancelCenter()');
    if (!at) return false;
    await this.clickAt(at, 'cancel button');
    return true;
  }

  /** Presses "Send now" on a message waiting in the page's queue. Returns false when it is not queued. */
  async sendQueuedNow(text: string): Promise<boolean> {
    const at = await this.bridge<[number, number] | null>(`queuedSendNowCenter(${JSON.stringify(looseText(text))})`);
    if (!at) return false;
    await this.clickAt(at, 'Send now button');
    return true;
  }

  async reloadPage(): Promise<void> {
    if (this.pageSession) {
      this.frameSession = null;
      this.childFrames.clear();
      await this.cdp?.send('Page.reload', {}, this.pageSession).catch(() => undefined);
    }
  }

  /** Lists Remote Control instances from the site's own `ListInstances` call. */
  async listInstances(): Promise<WebInstance[]> {
    await this.ensureBrowser();
    await this.ensureTab();
    const cdp = this.requireCdp();
    const session = this.requirePage();
    await cdp.send('Network.enable', {}, session);
    const listRequestIds = new Set<string>();
    const seen = Promise.withResolvers<string>();
    const offRequest = cdp.on('Network.requestWillBeSent', (params, sessionId) => {
      const request = params.request;
      if (sessionId === session && request && typeof request === 'object' && 'url' in request
        && typeof request.url === 'string' && request.url.includes('/ListInstances') && typeof params.requestId === 'string') {
        listRequestIds.add(params.requestId);
      }
    });
    const off = cdp.on('Network.loadingFinished', (params, sessionId) => {
      if (sessionId === session && typeof params.requestId === 'string' && listRequestIds.has(params.requestId)) {
        seen.resolve(params.requestId);
      }
    });
    const timer = setTimeout(() => {
      void cdp.send<{ result: { value?: unknown } }>('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true }, session)
        .then(({ result }) => String(result.value ?? ''), () => '')
        .then((text) => seen.reject(new Error(/Welcome to Antigravity\s+Sign in/.test(text)
          ? 'The browser is signed out of Antigravity (Google sign-in needed)'
          : 'The site did not list its instances')));
    }, 30_000);
    try {
      this.frameSession = null;
      this.childFrames.clear();
      await cdp.send('Page.navigate', { url: SITE }, session);
      const requestId = await seen.promise;
      const { body } = await cdp.send<{ body: string }>('Network.getResponseBody', { requestId }, session);
      return parseInstances(body);
    } finally {
      clearTimeout(timer);
      off();
      offRequest();
      await cdp.send('Network.disable', {}, session).catch(() => undefined);
    }
  }

  dispose(): void {
    this.cdp?.close();
    this.cdp = null;
    this.pageSession = null;
    this.frameSession = null;
    this.childFrames.clear();
  }

  private async ensureBrowser(): Promise<void> {
    if (this.cdp && !this.cdp.isClosed) return;
    this.cdp = null;
    this.pageSession = null;
    this.frameSession = null;
    this.childFrames.clear();
    let cdp: Cdp;
    try {
      cdp = await Cdp.connect(this.cdpBase());
    } catch (error) {
      if (!this.opts.ensureBrowserCommand) throw error;
      this.opts.log(`Browser CDP did not answer (${error instanceof Error ? error.message : String(error)}); starting it`);
      await runShell(this.opts.ensureBrowserCommand);
      cdp = await Cdp.connect(this.cdpBase());
    }
    // A freshly navigated iframe attaches before its URL is known, so every child
    // iframe session is kept and the UI frame is picked by asking each for its host.
    cdp.on('Target.attachedToTarget', (params, sessionId) => {
      const info = params.targetInfo;
      if (sessionId !== this.pageSession || !info || typeof info !== 'object' || typeof params.sessionId !== 'string') return;
      if ('type' in info && info.type === 'iframe') {
        this.childFrames.add(params.sessionId);
      }
    });
    cdp.on('Target.detachedFromTarget', (params) => {
      if (typeof params.sessionId === 'string') this.childFrames.delete(params.sessionId);
      if (params.sessionId === this.frameSession) this.frameSession = null;
      if (params.sessionId === this.pageSession) {
        this.pageSession = null;
        this.frameSession = null;
        this.childFrames.clear();
      }
    });
    cdp.onClose(() => {
      if (this.cdp === cdp) {
        this.cdp = null;
        this.pageSession = null;
        this.frameSession = null;
        this.childFrames.clear();
      }
    });
    this.cdp = cdp;
  }

  private async ensureTab(): Promise<void> {
    const cdp = this.requireCdp();
    if (this.pageSession) return;
    const { targetInfos } = await cdp.send<{ targetInfos: Array<{ targetId: string; type: string; url: string }> }>('Target.getTargets');
    let targetId = this.opts.state.tabTargetId;
    if (!targetId || !targetInfos.some((t) => t.targetId === targetId && t.type === 'page')) {
      ({ targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', background: true }));
      this.opts.state.tabTargetId = targetId;
      this.opts.onStateChange();
      this.opts.log(`Opened background tab ${targetId}`);
    }
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    this.pageSession = sessionId;
    await cdp.send('Page.enable', {}, sessionId);
    // A background tab must keep rendering and keep its timers running.
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => undefined);
    await cdp.send('Page.setWebLifecycleState', { state: 'active' }, sessionId).catch(() => undefined);
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  }

  private async ensureConversation(): Promise<void> {
    const state = this.opts.state;
    if (!state.instanceId) {
      await this.locateConversation();
      return;
    }
    if (!(await this.onInstancePage(state.instanceId))) {
      try {
        await this.openInstance(state.instanceId);
      } catch (error) {
        // The instance may be gone (an `agy` restart gets a new one); search again next time.
        this.forgetInstance();
        throw error;
      }
    }
    if (!(await this.selectConversation())) {
      this.opts.log(`Conversation "${this.opts.conversation}" is not on ${state.instanceName ?? state.instanceId}; searching other instances`);
      await this.locateConversation();
    }
  }

  /** Drops the remembered instance so the next ensureReady() searches every online instance. */
  forgetInstance(): void {
    if (!this.opts.state.instanceId) return;
    this.opts.log(`Forgetting instance ${this.opts.state.instanceName ?? this.opts.state.instanceId}`);
    this.opts.state.instanceId = undefined;
    this.opts.state.instanceName = undefined;
    this.opts.onStateChange();
  }

  /** Finds the instance that has the conversation, preferred instance first. */
  private async locateConversation(): Promise<void> {
    const instances = (await this.listInstances()).filter((instance) => instance.online);
    const preferred = this.opts.preferredInstance;
    instances.sort((a, b) => Number(b.name === preferred) - Number(a.name === preferred));
    for (const instance of instances) {
      await this.openInstance(instance.id);
      if (await this.selectConversation()) {
        this.opts.state.instanceId = instance.id;
        this.opts.state.instanceName = instance.name;
        this.opts.onStateChange();
        this.opts.log(`Using "${this.opts.state.conversationTitle}" on ${instance.name}`);
        return;
      }
    }
    throw new Error(`No online Antigravity instance has a conversation named "${this.opts.conversation}" (checked ${instances.map((i) => i.name).join(', ') || 'none'})`);
  }

  private async onInstancePage(instanceId: string): Promise<boolean> {
    const { result } = await this.requireCdp().send<{ result: { value?: unknown } }>(
      'Runtime.evaluate', { expression: 'location.href', returnByValue: true }, this.requirePage());
    return typeof result.value === 'string' && result.value.startsWith(`${SITE}r/${instanceId}`) && await this.findFrame();
  }

  /** Picks the UI frame among the tab's iframe sessions by asking each for its host. */
  private async findFrame(): Promise<boolean> {
    if (this.frameSession) return true;
    const cdp = this.requireCdp();
    for (const sessionId of [...this.childFrames]) {
      try {
        const { result } = await cdp.send<{ result: { value?: unknown } }>(
          'Runtime.evaluate', { expression: 'location.host', returnByValue: true }, sessionId, 3_000);
        if (result.value === FRAME_HOST) {
          this.frameSession = sessionId;
          return true;
        }
      } catch {
        // That frame is gone or still loading.
      }
    }
    return false;
  }

  private async openInstance(instanceId: string): Promise<void> {
    this.frameSession = null;
    this.childFrames.clear();
    await this.requireCdp().send('Page.navigate', { url: `${SITE}r/${instanceId}` }, this.requirePage());
    await this.waitForSidebar();
  }

  /** Waits for the UI iframe, stepping through the first-visit onboarding without changing its settings. */
  private async waitForSidebar(): Promise<void> {
    for (let i = 0; i < 45; i++) {
      await sleep(1_000);
      if (!(await this.findFrame())) continue;
      let snap: WebSnapshot;
      try {
        snap = await this.snapshot();
      } catch {
        continue;
      }
      if (snap.sidebarReady) {
        const dismiss = await this.bridge<[number, number] | null>('buttonCenter("Dismiss")');
        if (dismiss) await this.clickAt(dismiss, 'Dismiss');
        return;
      }
      for (const label of ['Next', 'Get started', 'Continue', 'Done']) {
        if (snap.buttons.includes(label)) {
          await this.clickAt(await this.bridge<[number, number] | null>(`buttonCenter(${JSON.stringify(label)})`), label);
          break;
        }
      }
    }
    throw new Error('The Antigravity page did not finish loading');
  }

  /** Selects the conversation in the sidebar. Returns false when this instance does not list it. */
  private async selectConversation(): Promise<boolean> {
    const snap = await this.snapshot();
    const wanted = this.opts.conversation.toLowerCase();
    const row = snap.rows.find((r) => r.id === this.opts.state.cascadeId)
      ?? snap.rows.find((r) => r.id === this.opts.conversation)
      ?? snap.rows.find((r) => r.title.toLowerCase() === wanted)
      ?? snap.rows.find((r) => r.title.toLowerCase().includes(wanted));
    if (!row) return false;
    if (this.opts.state.cascadeId !== row.id || this.opts.state.conversationTitle !== row.title) {
      this.opts.state.cascadeId = row.id;
      this.opts.state.conversationTitle = row.title;
      this.opts.onStateChange();
    }
    if (!row.selected) {
      await this.clickAt(await this.bridge<[number, number] | null>(`rowCenter(${JSON.stringify(row.id)})`), 'conversation row');
    }
    for (let i = 0; i < 30; i++) {
      const current = await this.snapshot();
      if (current.rows.some((r) => r.id === row.id && r.selected) && current.hasInput) {
        await this.loadAllOlder();
        return true;
      }
      await sleep(500);
    }
    throw new Error(`Conversation "${row.title}" did not open`);
  }

  private async bridge<T>(call: string): Promise<T> {
    const { result, exceptionDetails } = await this.frameCall<{ result: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      'Runtime.evaluate',
      { expression: `${PAGE_SCRIPT};window.__agyBridge.${call}`, returnByValue: true, awaitPromise: true },
    );
    if (exceptionDetails) {
      throw new Error(`Page script failed: ${exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'unknown error'}`);
    }
    // The page script returns the documented shape for each bridge call.
    return result.value as T;
  }

  private async frameCall<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
    if (!(await this.findFrame()) || !this.frameSession) throw new Error('The Antigravity UI frame is not attached');
    return this.requireCdp().send<T>(method, params, this.frameSession);
  }

  private async clickAt(point: [number, number] | null, what: string): Promise<void> {
    if (!point) throw new Error(`Could not find the ${what} on the page`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.frameCall('Input.dispatchMouseEvent', { type, x: point[0], y: point[1], button: 'left', clickCount: 1 });
    }
  }

  private requireCdp(): Cdp {
    if (!this.cdp || this.cdp.isClosed) throw new Error('The browser connection is closed');
    return this.cdp;
  }

  private requirePage(): string {
    if (!this.pageSession) throw new Error('The Antigravity tab is not attached');
    return this.pageSession;
  }

  private cdpBase(): string {
    const port = readFileSync(this.opts.cdpPortFile, 'utf8').trim();
    if (!/^\d+$/.test(port)) throw new Error(`${this.opts.cdpPortFile} does not hold a port number`);
    return `http://127.0.0.1:${port}`;
  }
}

/** Parses the JSPB body of `ListInstances`: `[[[id, [name, version, null, 1], status, …], …], …]` (status 1 = online). */
export function parseInstances(body: string): WebInstance[] {
  const parsed: unknown = JSON.parse(body);
  const list = Array.isArray(parsed) && Array.isArray(parsed[0]) ? parsed[0] : [];
  const instances: WebInstance[] = [];
  for (const entry of list) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) continue;
    instances.push({
      id: entry[0],
      name: String(entry[1][0] ?? entry[0]),
      version: String(entry[1][1] ?? ''),
      online: entry[2] === 1,
    });
  }
  return instances;
}

function runShell(command: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  execFile('bash', ['-lc', command], { timeout: 180_000 }, (error) => (error ? reject(error) : resolve()));
  return promise;
}
