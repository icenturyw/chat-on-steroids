/** Short-lived browser RPCs. Claims are never replayed, including after response loss. */
import { randomUUID } from 'node:crypto';
import { BROWSER_LIMITS, type BrowserCommand, type BrowserResult, type BrowserTool } from '../shared/browser-control.js';
import { wakeBrowserWork } from './browser-wake.js';

interface Pending {
  browserId: string;
  command: BrowserCommand;
  claimed: boolean;
  claiming: boolean;
  allowed: () => Promise<boolean>;
  /** The binding generation the caller named, or undefined when it named none (no check, as before). */
  expectedGeneration?: string;
  /** The binding of the host that claimed the request, taken at the claim: a later replacement cannot rewrite who answered. */
  answeredBinding?: BrowserBinding;
  finish: (result: BrowserResult) => void;
}
/**
 * Whether the app itself, not a companion's header, established that a poller is the built-in browser's own worker
 * (#2356). `generation` is an opaque, non-secret label minted by the app for one continuous worker instance.
 */
export interface BrowserBinding { verified: boolean; generation?: string }
/** What a browser's own extension build says it runs in (the `x-extension-host` header); `unknown` when it says nothing usable. */
export type BrowserHost = 'cos' | 'browser' | 'unknown';
export const browserHost = (value: unknown): BrowserHost => value === 'cos' || value === 'browser' ? value : 'unknown';

interface BrowserClient {
  id: string;
  name: string;
  enabled: boolean;
  host: BrowserHost;
  binding: BrowserBinding;
}
interface TabPage {
  browser: { binding: BrowserBinding };
  browserId: string;
  tabs: unknown[];
  total: number;
  nextOffset: number | null;
}
const STALE_BINDING = 'BROWSER_BINDING_STALE: the built-in browser was replaced, reconnected or is not verified. List browsers again for its current binding.';
const UNCONFIRMED_AFTER_REPLACEMENT = 'BROWSER_RESULT_UNCONFIRMED: the browser host was replaced after the operation was dispatched. Inspect the tab before repeating any action.';
const uuid = /^[a-f\d-]{36}$/i;
const tabHandle = /^([a-f\d-]{36}):(\d+)$/i;
const offline = 'BROWSER_OFFLINE: no companion browser is registered. Check the companion extension connection, then retry browser_tabs list.';
const extensionPermission = 'BROWSER_EXTENSION_PERMISSION: Chrome must grant the companion its debugger and tabs permissions. Reload/update the extension.';

export class BrowserControlBroker {
  private epoch = randomUUID();
  private clients = new Map<string, { name: string; seen: number; enabled: boolean; host: BrowserHost; instance: string | null; generation: string | null }>();
  private pending = new Map<string, Pending>();

  constructor(private wake = () => wakeBrowserWork('browser-control')) {}

  browsers(): BrowserClient[] {
    const now = Date.now();
    return [...this.clients].filter(([, client]) => now - client.seen < BROWSER_LIMITS.presenceMs)
      .map(([id, { name, enabled, host, generation }]) => ({ id, name, enabled, host, binding: generation ? { verified: true, generation } : { verified: false } }));
  }

  /**
   * `instance` is the proof the app minted for the built-in browser's own worker and handed only to it; the bridge
   * passes it when the poll carried that proof. A header or a browser id supplied by a companion never verifies.
   */
  poll(browserId: string, name: string, enabled: boolean, host?: unknown, instance?: string | null): { epoch: string; requests: string[]; unproven?: true } {
    if (!uuid.test(browserId)) throw new Error('Invalid browser identity');
    for (const [id, client] of this.clients) if (Date.now() - client.seen >= BROWSER_LIMITS.presenceMs) this.clients.delete(id);
    const known = this.clients.get(browserId);
    const proof = typeof instance === 'string' && instance !== '' && browserHost(host) === 'cos' ? instance : null;
    // A verified browser's id cannot be taken over by a poll without the app's proof: it gets no work and changes nothing.
    if (known?.instance && !proof) return { epoch: this.epoch, requests: [], unproven: true };
    if (!known && this.clients.size >= BROWSER_LIMITS.clients) throw new Error('Too many browser connections');
    // One generation per continuous worker instance: a replacement, a reconnect after the presence lapsed (the record
    // was dropped above) and a reset (which clears the records) each mint a new one.
    const generation = proof ? (known?.instance === proof && known.generation ? known.generation : randomUUID()) : null;
    this.clients.set(browserId, { name: name.slice(0, 80), seen: Date.now(), enabled, host: browserHost(host), instance: proof, generation });
    if (known?.generation && known.generation !== generation) this.retireGeneration(browserId, generation);
    return { epoch: this.epoch, requests: enabled ? [...this.pending].filter(([, p]) => p.browserId === browserId && !p.claimed && !p.claiming)
      .map(([id]) => id) : [] };
  }

  async claim(browserId: string, id: string, epoch: string,
    ownerProofs: ReadonlyArray<{ owner: string; sessionId: string }> = []): Promise<BrowserCommand | null> {
    const p = this.pending.get(id);
    if (!p || p.browserId !== browserId || epoch !== this.epoch || p.claimed || p.claiming) return null;
    p.claiming = true;
    // Taken before any await: a replacement during the permission wait must not rewrite who is answering.
    const answeringBinding = this.bindingOf(p.browserId);
    const allowed = await p.allowed().catch(() => false);
    // Async policy reads cannot revive an expired/retired request.
    if (this.pending.get(id) !== p || p.command.expiresAt <= Date.now()) return null;
    if (!allowed) { p.finish({ error: 'BROWSER_PERMISSION_REVOKED: request was not dispatched.' }); return null; }
    if (p.expectedGeneration !== undefined && this.generationOf(p.browserId) !== p.expectedGeneration) {
      p.finish({ error: STALE_BINDING + ' The request was not dispatched.' }); return null;
    }
    // Only the bridge supplies these proofs from the canonical request index. A browser's
    // held-owner hints never authorize another session or the legacy anonymous principal.
    const aliases = [...new Set(ownerProofs.slice(0, 32)
      .filter(proof => proof.owner.startsWith('request:') && `session:${proof.sessionId}` === p.command.owner)
      .map(proof => proof.owner))];
    if (aliases.length) p.command.ownerAliases = aliases;
    p.claimed = true;
    p.answeredBinding = answeringBinding;
    return p.command;
  }

  result(browserId: string, id: string, epoch: string, result: BrowserResult): boolean {
    const p = this.pending.get(id);
    if (!p || p.browserId !== browserId || epoch !== this.epoch || !p.claimed) return false;
    // A result from a host that has since been replaced is refused: it is not confirmation of anything.
    if (p.expectedGeneration !== undefined && this.generationOf(browserId) !== p.expectedGeneration) {
      p.finish({ error: UNCONFIRMED_AFTER_REPLACEMENT }); return false;
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > BROWSER_LIMITS.resultBytes) {
      p.finish({ error: 'BROWSER_RESULT_TOO_LARGE: operation may have completed; inspect before repeating it.' });
    } else p.finish(result);
    return true;
  }

  async check(browserId: string, id: string, epoch: string): Promise<boolean> {
    const p = this.pending.get(id);
    if (!p || p.browserId !== browserId || epoch !== this.epoch || !p.claimed) return false;
    const allowed = await p.allowed().catch(() => false);
    const current = p.expectedGeneration === undefined || this.generationOf(browserId) === p.expectedGeneration;
    return allowed && current && this.pending.get(id) === p && p.command.expiresAt > Date.now();
  }

  async execute(tool: BrowserTool, input: Record<string, unknown>, owner: string, conversationId: string | null,
    allowed: () => Promise<boolean>): Promise<BrowserResult> {
    const args = { ...input };
    const browsers = this.browsers();
    let browserId = typeof args.browserId === 'string' ? args.browserId : undefined;
    if (typeof args.tabId === 'string') {
      const match = tabHandle.exec(args.tabId);
      if (!match || !Number.isSafeInteger(Number(match[2]))) return { error: 'BROWSER_TAB_INVALID: use a tabId returned by browser_tabs.' };
      browserId = match[1]!;
      args.tabId = Number(match[2]);
    }
    if (!browserId) {
      if (!browsers.length) return { error: offline };
      if (browsers.length > 1) {
        if (tool === 'browser_tabs' && args.action === 'list' && args.expectedGeneration === undefined) return this.listBrowsers(browsers, args, owner, conversationId, allowed);
        return { error: 'BROWSER_REQUIRED: list tabs, then specify the intended browserId.' };
      }
      browserId = browsers[0]!.id;
    }
    const client = browsers.find(b => b.id === browserId);
    if (!client) return { error: 'BROWSER_OFFLINE: this browser incarnation is no longer connected. List browsers again.' };
    delete args.browserId;
    const pending = this.enqueue(client, tool, args, owner, conversationId, allowed);
    if (!(pending instanceof Promise)) return pending;
    this.wake();
    return pending;
  }

  private async listBrowsers(browsers: BrowserClient[], args: Record<string, unknown>, owner: string,
    conversationId: string | null, allowed: () => Promise<boolean>): Promise<BrowserResult> {
    // List is observational. Ask each exact incarnation using the same per-browser page.
    const epoch = this.epoch;
    const requests = browsers.map(client => this.enqueue(client, 'browser_tabs', args, owner, conversationId, allowed));
    if (requests.some(request => request instanceof Promise)) this.wake();
    const results = await Promise.all(requests);
    const tabs: unknown[] = [];
    const pages = browsers.map((client, index) => {
      const result = results[index]!;
      const page = result.value as TabPage | undefined;
      if (result.error) return { ...client, error: result.error.slice(0, 1000) };
      // The companion's tab budget counts serialized rows before adding array punctuation.
      if (page?.browserId !== client.id || !Number.isSafeInteger(page.total) ||
          !(page.nextOffset === null || Number.isSafeInteger(page.nextOffset)) ||
          !Array.isArray(page.tabs) || page.tabs.length > 500 ||
          JSON.stringify(page.tabs).length > BROWSER_LIMITS.textChars + page.tabs.length + 2) {
        return { ...client, error: 'BROWSER_LIST_INVALID: the companion returned an invalid tab page.' };
      }
      tabs.push(...page.tabs);
      return { ...client, binding: page.browser.binding, total: page.total, nextOffset: page.nextOffset };
    });
    if (pages.every(page => 'error' in page)) {
      return { error: pages.map(page => `${page.name} (${page.id}): ${page.error}`).join('\n') };
    }
    if (!await allowed().catch(() => false)) return { error: 'BROWSER_PERMISSION_REVOKED: the tab list was withheld.' };
    if (epoch !== this.epoch) return { error: 'BROWSER_LIST_EXPIRED: the bridge restarted during discovery. List tabs again.' };
    return { value: { browsers: pages, tabs,
      guidance: 'Choose a tab by title/URL and use its exact tabId. To continue a browser’s list, pass its id as browserId and its nextOffset as offset. Creating a tab requires browserId when several browsers are connected.' } };
  }

  private enqueue(client: BrowserClient, tool: BrowserTool, args: Record<string, unknown>, owner: string,
    conversationId: string | null, allowed: () => Promise<boolean>): Promise<BrowserResult> | BrowserResult {
    if (!client.enabled) return { error: extensionPermission };
    if (this.pending.size >= BROWSER_LIMITS.pending) return { error: 'BROWSER_BUSY: too many pending requests; no operation was dispatched.' };
    const { expectedGeneration: requested, ...payload } = args;
    const expectedGeneration = typeof requested === 'string' ? requested : undefined;
    if (expectedGeneration !== undefined && client.binding.generation !== expectedGeneration)
      return { error: STALE_BINDING + ' Nothing was dispatched.' };
    const id = randomUUID();
    const timeoutMs = tool === 'browser_evaluate' ? BROWSER_LIMITS.evaluateTimeoutMs : BROWSER_LIMITS.timeoutMs;
    const command: BrowserCommand = { id, epoch: this.epoch, owner, conversationId, tool, args: payload, expiresAt: Date.now() + timeoutMs };
    return new Promise<BrowserResult>(resolve => {
      const timer = setTimeout(() => p.finish({ error: p.claimed
        ? 'BROWSER_RESULT_UNCONFIRMED: the operation was dispatched but its result was not received. Inspect the tab before repeating any action.'
        : 'BROWSER_NOT_DISPATCHED: the extension did not claim this request before its deadline.' }), timeoutMs);
      timer.unref?.();
      const p: Pending = { browserId: client.id, command, claimed: false, claiming: false, allowed, expectedGeneration, finish: result => {
        if (this.pending.get(id) !== p) return;
        this.pending.delete(id); clearTimeout(timer);
        const value = result.value;
        if (tool === 'browser_tabs' && args.action === 'list' && value && typeof value === 'object' && !Array.isArray(value)) {
          const browser = { id: client.id, name: client.name, host: client.host, binding: p.answeredBinding ?? client.binding };
          resolve({ ...result, value: { ...value, browser } });
        } else resolve(result);
      } };
      this.pending.set(id, p);
    });
  }

  private bindingOf(browserId: string): BrowserBinding {
    const generation = this.generationOf(browserId);
    return generation ? { verified: true, generation } : { verified: false };
  }
  private generationOf(browserId: string): string | null {
    const client = this.clients.get(browserId);
    return client && Date.now() - client.seen < BROWSER_LIMITS.presenceMs ? client.generation : null;
  }
  /** A new generation ends every call that named the old one: undispatched ones are refused, dispatched ones stay unknown. */
  private retireGeneration(browserId: string, current: string | null): void {
    for (const p of [...this.pending.values()]) {
      if (p.browserId !== browserId || p.expectedGeneration === undefined || p.expectedGeneration === current) continue;
      p.finish({ error: p.claimed ? UNCONFIRMED_AFTER_REPLACEMENT : STALE_BINDING + ' The request was not dispatched.' });
    }
  }
  reset(): void {
    for (const p of this.pending.values()) p.finish({ error: p.claimed
      ? 'BROWSER_RESULT_UNCONFIRMED: bridge stopped after dispatch. Inspect before repeating the operation.'
      : 'BROWSER_NOT_DISPATCHED: bridge stopped.' });
    this.clients.clear(); this.epoch = randomUUID();
  }
}

export const browserControl = new BrowserControlBroker();
