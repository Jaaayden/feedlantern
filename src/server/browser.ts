import { previewDateSelection, dateSelectionRects } from './dates.js';
import { randomUUID } from 'node:crypto';
import { chromium, type Browser, type BrowserContext, type Cookie, type Page } from 'playwright';
import type {
  DetectionResult,
  ElementMap,
  ExtractedItem,
  FieldName,
  PickRequest,
  PaginationReport,
  PaginationRules,
  PickResult,
  Rect,
  ScreenFrame,
  SegmentResult,
  SelectionRules,
} from '../shared/types';
import { cookiesForUrl, toPlaywrightCookies } from './cookies';
import { hitTest, linkFor } from '../shared/element-map';
import { redactForLog } from './log';
import { extractPage } from './extraction';
import { collectPages, PAGINATION_BUDGET_MS, type CollectResult } from './pagination';
import { prepareScrollContent } from './page-preparation';
import { FetchTimeoutError, hostOf } from './fetch-errors';
import { LocalizedError, lt, msg, rawText, type LocalizedText } from './i18n.js';
import { isMessageKey, type MessageKey } from '../shared/i18n.js';
import type { FetchNetworkOptions } from './fetch-options';
import {
  allowedHostListFromEnv,
  createRestrictedForwardProxy,
  installNetworkPolicy,
  NetworkPolicy,
  policyOptionsFor,
  type NetworkPolicyOptions,
  type RestrictedForwardProxy,
} from './network';

const VIEWPORT = { width: 1280, height: 800 } as const;
const MAX_EDITOR_SESSIONS = 2;
const SESSION_IDLE_MS = 5 * 60 * 1000;
const BROWSER_IDLE_MS = 30_000;
const SCRAPE_BLOCKED_RESOURCES: ReadonlySet<string> = new Set(['image', 'media', 'font']);
const NAVIGATION_TIMEOUT_MS = 30_000;
const SELECTOR_TIMEOUT_MS = 15_000;
const ACTION_SETTLE_MS = 80;
// The editor scrolls tall screenshots locally. Each capture is one segment,
// well below Chromium's texture limit; the editor asks for the next segment
// when the user scrolls near the bottom, up to MAX_DOCUMENT_HEIGHT in total.
const SEGMENT_HEIGHT = 8_000;
const MAX_DOCUMENT_HEIGHT = 48_000;
const MAX_MAP_NODES = 6_000; // per segment
const DOCUMENT_HEIGHT_SCRIPT = 'Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)';
const SCREENSHOT_QUALITY = 75;
const BROWSER_OPERATION_TIMEOUT_MS = 60_000;
// A multi-page run stops itself at its budget; this backstop only catches a hang.
const PAGINATED_OPERATION_TIMEOUT_MS = PAGINATION_BUDGET_MS + 90_000;

export interface BrowserOpenOptions {
  signal?: AbortSignal;
  url: string;
  cookies?: Cookie[];
  waitMs: number;
  waitForSelector?: string;
  /** The feed's network profile: proxy, User-Agent, Referer and extra headers. */
  network?: FetchNetworkOptions;
}

export interface BrowserScrapeOptions extends BrowserOpenOptions {
  rules: SelectionRules;
  pagination?: PaginationRules | null;
  /** Links the feed already stored; a page of only those ends a multi-page run. */
  isKnown?: (link: string) => boolean;
  /** Receives which pages were fetched and why collection stopped, and the items of page 1. */
  onReport?: (report: PaginationReport, firstPage: ExtractedItem[]) => void;
}

function paginated(pagination?: PaginationRules | null): pagination is PaginationRules {
  return !!pagination && pagination.maxPages > 1;
}

export interface BrowserServiceOptions {
  dnsOverHttps?: boolean;
  backgroundConcurrency?: number;
  allowedHosts?: string[];
  executablePath?: string;
  /** Release an unused Chromium process after this delay; milliseconds. */
  idleTimeoutMs?: number;
}

export class BrowserServiceError extends LocalizedError {
  constructor(text: LocalizedText) {
    super(text);
    this.name = 'BrowserServiceError';
  }
}

export class BrowserBusyError extends BrowserServiceError {
  constructor(text = msg('error.browserBusy')) {
    super(text);
    this.name = 'BrowserBusyError';
  }
}

interface BrowserSession {
  id: string;
  context: BrowserContext;
  page: Page;
  busy: boolean;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
  pointer?: { x: number; y: number };
  waitMs: number;
  network?: FetchNetworkOptions;
  /** Page global holding the elements of the latest element map. */
  mapKey: string;
  map?: ElementMap;
  /** Captured height so far: the first segment plus any later ones. */
  frameHeight?: number;
  /** The page opened at first, for a multi-page preview in a separate tab. */
  sourceUrl: string;
  waitForSelector?: string;
  /** Set while the session itself opens a tab, so the popup guard keeps it. */
  openingTab: boolean;
}

interface RawPickResult {
  selector: string;
  rects: Rect[];
  count: number;
  sampleText: string;
  warning?: string;
}

const PICK_SCRIPT = String.raw`(request, mapKey) => {
  function clean(value) { return (value || '').replace(/\s+/g, ' ').trim(); }
  function escaped(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
    return value.replace(/[^a-zA-Z0-9_-]/g, function(character) { return '\\' + character; });
  }
  const dynamic = /(?:^|[-_])(?:[a-f0-9]{6,}|\d{3,})(?:$|[-_])/i;
  function stable(value) { return Boolean(value) && value.length <= 64 && !dynamic.test(value); }
  // Rects are in document pixels, matching the full-page screenshot.
  const limitHeight = request.frameHeight || innerHeight;
  function visibleRect(element) {
    const rect = element.getBoundingClientRect();
    const x = rect.x + scrollX;
    const y = rect.y + scrollY;
    if (rect.width <= 0 || rect.height <= 0 || y + rect.height <= 0 || x + rect.width <= 0 || x >= innerWidth || y >= limitHeight) return null;
    return { x: x, y: y, width: rect.width, height: rect.height };
  }
  // Counter classes (i1, i2, i3 ...) belong to one item only, so a selector
  // built from them would match a single row. Same rule as list detection.
  const positionalCache = new Map();
  function positionalOf(element) {
    const parent = element.parentElement;
    if (!parent) return null;
    let found = positionalCache.get(parent);
    if (found) return found;
    found = new Set();
    const byPattern = new Map();
    for (const child of Array.from(parent.children).slice(0, 2000)) {
      for (const name of child.classList) {
        if (!/\d/.test(name)) continue;
        const pattern = name.replace(/\d+/g, '#');
        let tokens = byPattern.get(pattern);
        if (!tokens) { tokens = new Map(); byPattern.set(pattern, tokens); }
        tokens.set(name, (tokens.get(name) || 0) + 1);
      }
    }
    for (const tokens of byPattern.values()) {
      if (tokens.size < 3) continue;
      for (const entry of tokens) if (entry[1] === 1) found.add(entry[0]);
    }
    positionalCache.set(parent, found);
    return found;
  }
  function segment(element) {
    const tag = element.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'name', 'aria-label', 'role']) {
      const value = element.getAttribute(attr) || '';
      if (stable(value)) return tag + '[' + attr + '="' + escaped(value) + '"]';
    }
    const id = element.id || '';
    if (stable(id)) return '#' + escaped(id);
    const positional = positionalOf(element);
    const classes = Array.from(element.classList).filter(stable).filter(function(value) { return !positional || !positional.has(value); }).filter(function(value) { return !/^(?:animated|animate__animated|aos-animate)$/.test(value); }).slice(0, 2).map(function(value) { return '.' + escaped(value); }).join('');
    return tag + classes;
  }
  function pathSelector(element, stop) {
    if (element === stop) return ':scope';
    const parts = [];
    let current = element;
    let depth = 0;
    while (current && current !== stop && current !== document.body && depth < 12) {
      let part = segment(current);
      const parent = current.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter(function(child) { return child.tagName === current.tagName; });
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(current) + 1) + ')';
      }
      parts.unshift(part);
      current = current.parentElement;
      depth += 1;
    }
    return parts.join(' > ');
  }
  function queryAll(root, selector) {
    try { return Array.from(root.querySelectorAll(selector)); } catch { return []; }
  }
  function globalSelector(element) {
    const simple = segment(element);
    if (queryAll(document, simple).length === 1) return simple;
    return pathSelector(element);
  }
  function showing(element) {
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  // The plain selector first, then the same selector scoped by up to five
  // ancestors, each step a direct-child chain that still contains the element.
  function scopedSelectors(element, simple) {
    const selectors = [simple];
    const parts = [];
    let current = element.parentElement;
    let depth = 0;
    while (current && current !== document.documentElement && depth < 5) {
      parts.unshift(segment(current));
      selectors.push(parts.join(' > ') + ' > ' + simple);
      if (current === document.body) break;
      current = current.parentElement;
      depth += 1;
    }
    return selectors;
  }
  function repeatedSelector(element) {
    // Prefer the first selector whose matches are all on screen: a footer or
    // hidden panel that shares the item's classes would otherwise be saved
    // into the rule and extracted as items.
    let fallback = null;
    for (const selector of scopedSelectors(element, segment(element))) {
      const matches = queryAll(document, selector);
      if (matches.length < 2 || matches.length > 500 || matches.indexOf(element) < 0) continue;
      if (fallback === null) fallback = selector;
      if (matches.every(showing)) return selector;
    }
    return fallback !== null ? fallback : globalSelector(element);
  }
  function repeatedItem(element) {
    const ancestors = [];
    let current = element;
    let depth = 0;
    while (current && current !== document.body && depth < 12) {
      ancestors.push(current);
      current = current.parentElement;
      depth += 1;
    }
    if (request.ancestorLevel !== undefined) {
      const selected = ancestors[Math.max(0, Math.min(ancestors.length - 1, request.ancestorLevel))];
      if (selected) return { element: selected, selector: repeatedSelector(selected) };
    }
    let best;
    ancestors.forEach(function(candidate, index) {
      const selector = repeatedSelector(candidate);
      const matches = queryAll(document, selector);
      if (matches.length < 2 || matches.length > 500) return;
      const tag = candidate.tagName.toLowerCase();
      const textLength = clean(candidate.textContent).length;
      const childCount = candidate.children.length;
      const score = (['article', 'li', 'tr'].includes(tag) ? 5 : 0) + (childCount >= 2 ? 2 : 0) + (textLength >= 20 ? 2 : 0) + (candidate.querySelector('a[href]') ? 1 : 0) - index * 0.05;
      if (!best || score > best.score) best = { element: candidate, selector: selector, score: score };
    });
    return best ? { element: best.element, selector: best.selector } : { element: element, selector: globalSelector(element) };
  }
  const mapState = mapKey ? window[mapKey] : null;
  const mapped = (mapState && mapState.elements) || [];
  let atPoint;
  if (request.node !== undefined && request.node !== null) {
    atPoint = mapped[request.node];
    if (!atPoint || !atPoint.isConnected) return { selector: '', rects: [], count: 0, sampleText: '', warning: 'error.pageChanged' };
  } else atPoint = document.elementFromPoint(request.x, request.y);
  if (!atPoint) return { selector: '', rects: [], count: 0, sampleText: '', warning: 'error.noElementAtPoint' };
  if (atPoint instanceof HTMLIFrameElement) return { selector: '', rects: [], count: 0, sampleText: '', warning: 'pick.iframe' };
  if (atPoint instanceof HTMLCanvasElement) return { selector: '', rects: [], count: 0, sampleText: '', warning: 'pick.canvas' };
  if (atPoint.getRootNode() instanceof ShadowRoot) return { selector: '', rects: [], count: 0, sampleText: '', warning: 'pick.shadowDom' };
  let target = atPoint;
  // exact: the user widened or narrowed the choice by hand; keep it as-is.
  if (request.target !== 'item' && !request.exact) {
    const selectors = {
      title: 'h1,h2,h3,h4,h5,h6,[class*="title"],[class*="headline"]',
      link: 'a[href]',
      description: 'p,[class*="summary"],[class*="description"],[class*="excerpt"]',
      image: 'img,source',
      date: 'time,[datetime],[class*="date"],[class*="time"]',
      next: 'a[href],button,[role="button"],input[type="submit"],input[type="button"]',
    };
    const meaningful = target.closest(selectors[request.target] || 'a,h1,h2,h3,h4,h5,h6,time,img,source,p,article,li');
    if (meaningful) target = meaningful;
  }
  let item = null;
  if (request.target === 'item') {
    item = request.exact ? { element: target, selector: repeatedSelector(target) } : repeatedItem(target);
  } else if (request.itemSelector) {
    try {
      const closest = target.closest(request.itemSelector);
      if (closest) item = { element: closest, selector: request.itemSelector };
    } catch { /* invalid selector is reported below */ }
  }
  const root = item ? item.element : null;
  // A rel="next" link is the most stable way to find the next page again.
  const relNext = request.target === 'next' && target.matches('a[rel~="next"]') && queryAll(document, 'a[rel~="next"]').length === 1;
  const selector = request.target === 'item' ? item.selector : relNext ? 'a[rel~="next"]' : root ? pathSelector(target, root) : globalSelector(target);
  if (!selector) return { selector: '', rects: [], count: 0, sampleText: '', warning: 'pick.noSelector' };
  const roots = root ? queryAll(document, request.itemSelector || item.selector) : [document.documentElement];
  const matches = [];
  if (request.target === 'item') matches.push.apply(matches, queryAll(document, selector));
  else if (root) {
    for (const candidate of roots) {
      if (selector === ':scope') matches.push(candidate);
      else matches.push.apply(matches, queryAll(candidate, selector));
    }
  } else matches.push.apply(matches, queryAll(document, selector));
  const rects = matches.map(visibleRect).filter(function(rect) { return Boolean(rect); }).slice(0, 100);
  const node = mapped.indexOf(request.target === 'item' ? item.element : target);
  return {
    ...(node >= 0 ? { node: node } : {}),
    selector: selector,
    rects: rects,
    count: matches.length,
    sampleText: clean((matches[0] || target).textContent).slice(0, 500),
    ...(!root && request.target !== 'item' && request.target !== 'next' ? { warning: 'pick.noItemSelector' } : {}),
  };
}`;

// Record every visible element so the editor can outline what is under the
// pointer without asking the server. The map is cumulative: the first segment
// starts it (reset), later segments only append elements that became visible,
// so existing indexes and parent links never change. The state stays in a page
// global (non-enumerable, random name) so a later pick can address elements by
// index; a navigation clears it, which picks report as a stale frame.
const MAP_SCRIPT = String.raw`(mapKey, limitHeight, maxNodes, reset) => {
  const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BR', 'WBR', 'OPTION']);
  const dynamic = /(?:^|[-_])(?:[a-f0-9]{6,}|\d{3,})(?:$|[-_])/i;
  const width = innerWidth;
  let state = reset ? null : window[mapKey];
  if (!state || !state.index) {
    state = { elements: [], index: new Map(), boxes: [], labels: [], links: {}, truncated: false, innerScroll: false };
    Object.defineProperty(window, mapKey, { value: state, configurable: true, enumerable: false, writable: true });
  }
  const elements = state.elements;
  const boxes = state.boxes;
  const labels = state.labels;
  const links = state.links;
  function label(element) {
    let text = element.tagName.toLowerCase();
    if (element.id && element.id.length <= 32 && !dynamic.test(element.id)) text += '#' + element.id;
    const classes = Array.from(element.classList).filter(function(value) { return value.length <= 32 && !dynamic.test(value); }).slice(0, 2);
    if (classes.length) text += '.' + classes.join('.');
    return text.slice(0, 64);
  }
  function visit(element, parent) {
    if (elements.length >= maxNodes) { state.truncated = true; return; }
    if (skip.has(element.tagName)) return;
    const style = getComputedStyle(element);
    if (style.display === 'none') return;
    const known = state.index.get(element);
    let own = known === undefined ? parent : known;
    if (!state.innerScroll && (style.overflowY === 'auto' || style.overflowY === 'scroll') && element.scrollHeight > element.clientHeight + 4 && element.clientHeight > 40) state.innerScroll = true;
    if (known === undefined && style.display !== 'contents' && style.visibility !== 'hidden' && style.opacity !== '0') {
      const rect = element.getBoundingClientRect();
      const x = rect.left + scrollX;
      const y = rect.top + scrollY;
      if (rect.width >= 2 && rect.height >= 2 && y < limitHeight && y + rect.height > 0 && x < width && x + rect.width > 0) {
        own = elements.length;
        elements.push(element);
        state.index.set(element, own);
        boxes.push(Math.round(x), Math.round(y), Math.round(rect.width), Math.round(rect.height), parent);
        labels.push(label(element));
        if (element instanceof HTMLAnchorElement && /^https?:/i.test(element.href)) links[own] = element.href;
      }
    }
    if (element.tagName.toLowerCase() === 'svg') return;
    for (const child of Array.from(element.children)) visit(child, own);
  }
  if (document.body) for (const child of Array.from(document.body.children)) visit(child, -1);
  return { boxes: boxes, labels: labels, links: links, truncated: state.truncated, innerScroll: state.innerScroll };
}`;

/** Width and height from a baseline or progressive JPEG header. */
function jpegSize(image: Buffer): { width: number; height: number } | undefined {
  let offset = 2;
  while (offset + 9 < image.length) {
    if (image[offset] !== 0xff) return undefined;
    const marker = image[offset + 1];
    const length = image.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: image.readUInt16BE(offset + 5), width: image.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return undefined;
}

/**
 * A one-line, actionable message for a Chromium launch failure. Playwright's own
 * message is a multi-line banner, which the API would replace with a generic hint.
 */
export function launchFailureMessage(message: string, executablePath?: string): LocalizedText | undefined {
  if (!/executable doesn't exist|playwright install/i.test(message)) return undefined;
  return msg(executablePath ? 'error.chromiumPathMissing' : 'error.chromiumMissing');
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new BrowserServiceError(msg('error.notFiniteNumber', { field }));
  return value;
}

function boundedWait(value: number): number {
  return Math.max(0, Math.min(120_000, finiteNumber(value, 'waitMs')));
}

/** A page opened but the "wait for element" selector never appeared. */
class WaitTimeoutError extends BrowserServiceError {}

/** Playwright's navigation timeout, or Chromium giving up on the connection. */
function isNavigationTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' || /Timeout \d+ms exceeded|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/.test(error.message);
}

/** "<what failed>: <detail>" with the original message as detail. */
function failed(action: MessageKey, error: unknown): LocalizedText {
  return msg('error.failedWithDetail', { action: { key: action }, detail: error instanceof Error ? error.message : String(error) });
}

function cleanError(error: unknown, fallback: MessageKey): BrowserServiceError | FetchTimeoutError {
  if (error instanceof BrowserServiceError || error instanceof FetchTimeoutError) return error;
  return new BrowserServiceError(failed(fallback, error));
}

function normalizeSelectorError(error: unknown, fallback: MessageKey): BrowserServiceError {
  const message = error instanceof Error ? error.message : String(error);
  if (/ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_PROXY_AUTH|ERR_NO_SUPPORTED_PROXIES/.test(message)) return new BrowserServiceError(msg('error.proxyConnectFailed'));
  if (/ERR_BLOCKED_BY_CLIENT/.test(message)) return new BrowserServiceError(msg('error.pageBlocked'));
  if (/Timeout|timed out/i.test(message)) return new BrowserServiceError(msg('error.pageLoadTimeout'));
  if (/ERR_CERT/.test(message)) return new BrowserServiceError(msg('error.certInvalid'));
  if (/selector|queryselector|syntaxerror|strict mode/i.test(message)) return new BrowserServiceError(msg('error.selectorInvalid', { detail: message }));
  return new BrowserServiceError(failed(fallback, error));
}

export class BrowserService {
  private readonly networkOptions: NetworkPolicyOptions;
  private readonly executablePath?: string;
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly activeContexts = new Set<BrowserContext>();
  /** Contexts with a network profile proxy each own a dedicated loopback proxy. */
  private readonly contextProxies = new WeakMap<BrowserContext, RestrictedForwardProxy>();
  private browser?: Browser;
  private browserPromise?: Promise<Browser>;
  private browserClosing?: Promise<void>;
  private browserIdleTimer?: NodeJS.Timeout;
  private readonly idleTimeoutMs: number;
  private proxy?: RestrictedForwardProxy;
  private openingSessions = 0;
  private scrapeSessions = 0;
  private disposing = false;
  /** Last launch failure written to the log; repeats are not logged again. */
  private lastLaunchError?: string;
  private readonly backgroundConcurrency: number;

  constructor(options: BrowserServiceOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? BROWSER_IDLE_MS;
    this.backgroundConcurrency = options.backgroundConcurrency ?? 1;
    if (!Number.isInteger(this.backgroundConcurrency) || this.backgroundConcurrency < 1 || this.backgroundConcurrency > 4) throw new BrowserServiceError(msg('error.backgroundConcurrency'));
    this.networkOptions = {
      allowedHosts: options.allowedHosts ?? allowedHostListFromEnv(),
      dnsOverHttps: options.dnsOverHttps,
    };
    this.executablePath = options.executablePath;
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browserIdleTimer) clearTimeout(this.browserIdleTimer);
    this.browserIdleTimer = undefined;
    await this.browserClosing;
    if (this.disposing) throw new BrowserServiceError(msg('error.browserClosing'));
    if (this.browser) return this.browser;
    if (this.browserPromise) return this.browserPromise;
    this.browserPromise = (async () => {
      this.proxy = await createRestrictedForwardProxy(this.networkOptions);
      try {
        // Keep Chromium's sandbox enabled. In Docker, run this process as a
        // non-root user with the seccomp profile recommended by Playwright.
        this.browser = await chromium.launch({
          headless: true,
          chromiumSandbox: true,
          // Do not allow WebRTC UDP or HTTP/3/QUIC to bypass the restricted
          // HTTP(S) proxy and its fixed-address SSRF checks.
          args: [
            '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
            '--disable-quic',
            '--disable-gpu',
            '--disable-software-rasterizer',
            '--renderer-process-limit=2',
            '--js-flags=--max-old-space-size=192',
            '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints,ProcessPerSiteUpToMainFrameThreshold',
          ],
          ...(this.executablePath ? { executablePath: this.executablePath } : {}),
        });
        this.lastLaunchError = undefined;
        return this.browser;
      } catch (error) {
        await this.proxy.close().catch(() => undefined);
        this.proxy = undefined;
        const message = error instanceof Error ? error.message : String(error);
        if (message !== this.lastLaunchError) {
          this.lastLaunchError = message;
          console.error(`Failed to start Chromium: ${redactForLog(message)}`);
        }
        const hint = launchFailureMessage(message, this.executablePath);
        if (hint) throw new BrowserServiceError(hint);
        throw cleanError(error, 'action.startChromium');
      }
    })();
    try {
      return await this.browserPromise;
    } finally {
      this.browserPromise = undefined;
    }
  }

  private scheduleBrowserIdle(): void {
    if (this.browserIdleTimer) clearTimeout(this.browserIdleTimer);
    if (this.disposing || !this.browser || this.activeContexts.size || this.openingSessions || this.scrapeSessions) return;
    this.browserIdleTimer = setTimeout(() => { void this.releaseIdleBrowser(); }, this.idleTimeoutMs);
    this.browserIdleTimer.unref();
  }

  private async releaseIdleBrowser(): Promise<void> {
    this.browserIdleTimer = undefined;
    if (this.disposing || this.activeContexts.size || this.openingSessions || this.scrapeSessions) return;
    const browser = this.browser, proxy = this.proxy;
    this.browser = undefined; this.proxy = undefined;
    const closing = (async () => {
      await browser?.close().catch(() => undefined);
      await proxy?.close().catch(() => undefined);
    })();
    this.browserClosing = closing;
    try { await closing; } finally { if (this.browserClosing === closing) this.browserClosing = undefined; }
  }

  /** Options passed to every browser.newContext(); exposed for isolation tests. */
  contextOptions(proxy: RestrictedForwardProxy | undefined, network?: FetchNetworkOptions) {
    return {
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      serviceWorkers: 'block' as const,
      acceptDownloads: false,
      ...(network?.userAgent ? { userAgent: network.userAgent } : {}),
      // Chromium has a built-in loopback bypass.  The explicit token makes
      // even localhost fixture traffic pass through our fixed-address proxy;
      // otherwise a loopback redirect could escape the DNS/IP policy.
      // A profile proxy gets its own restricted proxy with a random login, so
      // the user's real proxy credentials never reach Chromium and another
      // context cannot share the tunnel.
      proxy: proxy ? { server: proxy.url, bypass: '<-loopback>', ...(proxy.credentials ?? {}) } : undefined,
    };
  }

  private async createContext(cookies: Cookie[] | undefined, url: string, network?: FetchNetworkOptions, blockResourceTypes?: ReadonlySet<string>): Promise<BrowserContext> {
    const policy = new NetworkPolicy(policyOptionsFor(this.networkOptions, network?.proxy));
    await policy.assertAllowed(url);
    // Fail early, and clearly, when the proxy itself is not allowed.
    if (network?.proxy) await policy.resolveProxy(network.proxy);
    const browser = await this.ensureBrowser();
    const contextProxy = network?.proxy
      ? await createRestrictedForwardProxy({ ...this.networkOptions, upstream: network.proxy, requireAuth: true })
      : undefined;
    let context: BrowserContext;
    try {
      context = await browser.newContext(this.contextOptions(contextProxy ?? this.proxy, network));
    } catch (error) {
      await contextProxy?.close().catch(() => undefined);
      throw cleanError(error, 'action.createContext');
    }
    if (contextProxy) {
      this.contextProxies.set(context, contextProxy);
      context.once('close', () => { void contextProxy.close().catch(() => undefined); });
    }
    this.activeContexts.add(context);
    context.once('close', () => { this.activeContexts.delete(context); this.scheduleBrowserIdle(); });
    try {
      await installNetworkPolicy(context, policyOptionsFor(this.networkOptions, network?.proxy), network?.headers?.length ? { scopeUrl: url, headers: network.headers } : undefined, blockResourceTypes);
      if (cookies && cookies.length > 0) {
        const filtered = cookiesForUrl(cookies, url);
        if (filtered.length > 0) await context.addCookies(toPlaywrightCookies(filtered));
      }
      return context;
    } catch (error) {
      this.activeContexts.delete(context);
      await context.close().catch(() => undefined);
      throw cleanError(error, 'action.createContext');
    }
  }

  /** The upstream proxy failure behind a navigation error, if any. */
  private proxyFailure(page: Page): BrowserServiceError | undefined {
    const message = this.contextProxies.get(page.context())?.lastError;
    return message ? new BrowserServiceError(msg('error.proxyFailed', { detail: message })) : undefined;
  }

  /**
   * Open `options.url` in `page`. Later pages of a paginated feed pass the
   * previous page as `referer`; the first page uses the network profile's.
   */
  private async preparePage(page: Page, options: BrowserOpenOptions, rejectHttpErrors = false, referer?: string): Promise<void> {
    const waitMs = boundedWait(options.waitMs);
    this.contextProxies.get(page.context())?.resetError();
    try {
      let response: Awaited<ReturnType<Page['goto']>>;
      try {
        response = await page.goto(options.url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS, ...((referer ?? options.network?.referer) ? { referer: referer ?? options.network?.referer } : {}) });
      } catch (error) {
        // Only the host is named, so query parameters stay out of logs and alerts.
        if (isNavigationTimeout(error)) throw new FetchTimeoutError(hostOf(options.url), NAVIGATION_TIMEOUT_MS / 1000, this.contextProxies.has(page.context()));
        throw error;
      }
      // A plain-HTTP page whose proxy failed arrives as our proxy's 502 page.
      if (!response || response.status() >= 500) { const failure = this.proxyFailure(page); if (failure) throw failure; }
      if (rejectHttpErrors && response && response.status() >= 400) {
        const status = String(response.status());
        throw new BrowserServiceError(response.status() === 401 || response.status() === 403 ? msg('error.httpStatusAuth', { status }) : msg('error.httpStatus', { status }));
      }
      if (options.waitForSelector) {
        try { await page.waitForSelector(options.waitForSelector, { state: 'attached', timeout: SELECTOR_TIMEOUT_MS }); }
        catch (error) {
          if (isNavigationTimeout(error)) throw new WaitTimeoutError(msg('error.waitSelectorTimeout', { seconds: SELECTOR_TIMEOUT_MS / 1000 }));
          throw error;
        }
      }
      if (waitMs > 0) await page.waitForTimeout(waitMs);
      await prepareScrollContent(page);
    } catch (error) {
      const failure = this.proxyFailure(page);
      if (failure) throw failure;
      if (error instanceof FetchTimeoutError || error instanceof WaitTimeoutError) throw error;
      throw normalizeSelectorError(error, 'action.openPage');
    }
  }

  private scheduleIdle(session: BrowserSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (!session.busy && Date.now() - session.lastUsedAt >= SESSION_IDLE_MS) {
        void this.closeInternal(session.id, true);
      } else if (this.sessions.has(session.id)) {
        this.scheduleIdle(session);
      }
    }, SESSION_IDLE_MS);
    session.idleTimer.unref?.();
  }

  private touch(session: BrowserSession): void {
    session.lastUsedAt = Date.now();
    this.scheduleIdle(session);
  }

  private invalidateSession(session: BrowserSession): void {
    this.sessions.delete(session.id);
    this.activeContexts.delete(session.context);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    void session.context.close().catch(() => undefined);
  }

  private getSession(id: string): BrowserSession {
    const session = this.sessions.get(id);
    if (!session) throw new BrowserServiceError(msg('error.browserSessionExpired'));
    if (session.page.isClosed() || session.context.pages().length === 0) {
      this.sessions.delete(id);
      throw new BrowserServiceError(msg('error.browserPageClosed'));
    }
    return session;
  }

  private async withSession<T>(id: string, operation: (session: BrowserSession) => Promise<T>, timeoutMs = BROWSER_OPERATION_TIMEOUT_MS): Promise<T> {
    const session = this.getSession(id);
    if (session.busy) throw new BrowserBusyError();
    session.busy = true;
    this.touch(session);
    let timedOut = false;
    let timeout: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        timedOut = true;
        this.invalidateSession(session);
        reject(new BrowserServiceError(msg('error.browserOperationTimeout')));
      }, timeoutMs);
      timeout.unref?.();
    });
    try {
      return await Promise.race([operation(session), deadline]);
    } catch (error) {
      if (error instanceof BrowserServiceError) throw error;
      throw cleanError(error, 'action.browserOperation');
    } finally {
      if (timeout) clearTimeout(timeout);
      session.busy = false;
      if (!timedOut && this.sessions.has(session.id)) this.touch(session);
    }
  }

  /**
   * Capture one segment of the page, starting `top` pixels below the document
   * top, and extend (or with `reset`, restart) the element map to match.
   */
  private async capture(session: BrowserSession, top: number, reset: boolean) {
    const page = session.page;
    const viewport = page.viewportSize() ?? VIEWPORT;
    // Fixed headers render once at the top of a full-page capture; keep every
    // segment and the element map measured from the same scroll position.
    await page.evaluate("window.scrollTo({ left: 0, top: 0, behavior: 'instant' })");
    const measured = Number(await page.evaluate(DOCUMENT_HEIGHT_SCRIPT)) || viewport.height;
    const documentHeight = Math.max(viewport.height, Math.min(MAX_DOCUMENT_HEIGHT, Math.ceil(measured)));
    if (top >= documentHeight) throw new BrowserServiceError(msg('error.pageBottom'));
    const wanted = Math.min(SEGMENT_HEIGHT, documentHeight - top);
    const tall = top > 0 || wanted > viewport.height;
    const image = await page.screenshot({
      type: 'jpeg', quality: SCREENSHOT_QUALITY, scale: 'css', timeout: 15_000,
      ...(tall ? { fullPage: true, clip: { x: 0, y: top, width: viewport.width, height: wanted } } : {}),
    });
    // The document can shrink between measuring and capturing; trust the image.
    const size = jpegSize(image) ?? { width: viewport.width, height: wanted };
    const loaded = top + size.height;
    const maxNodes = MAX_MAP_NODES * Math.ceil(loaded / SEGMENT_HEIGHT);
    const map = await page.evaluate(`(${MAP_SCRIPT})(${JSON.stringify(session.mapKey)}, ${loaded}, ${maxNodes}, ${reset})`) as ElementMap;
    session.map = map;
    session.frameHeight = loaded;
    return {
      image: `data:image/jpeg;base64,${image.toString('base64')}`,
      width: size.width,
      height: size.height,
      documentHeight: Math.max(documentHeight, loaded),
      truncated: measured > MAX_DOCUMENT_HEIGHT,
      map,
    };
  }

  /** The first segment of the page and a fresh element map. */
  private async frame(session: BrowserSession): Promise<ScreenFrame> {
    try {
      const page = session.page;
      const viewport = page.viewportSize() ?? VIEWPORT;
      const captured = await this.capture(session, 0, true);
      return {
        sessionId: session.id,
        image: captured.image,
        width: captured.width,
        height: captured.height,
        viewportHeight: viewport.height,
        documentHeight: captured.documentHeight,
        url: page.url(),
        title: await page.title().catch(() => ''),
        map: captured.map,
        ...(captured.truncated ? { truncated: true } : {}),
      };
    } catch (error) {
      throw error instanceof BrowserServiceError ? error : cleanError(error, 'action.screenshot');
    }
  }

  /**
   * The next segment below what the editor already shows. `top` must equal the
   * height captured so far, so a repeated or stale request cannot skip a part.
   */
  async segment(id: string, top: number): Promise<SegmentResult> {
    if (!Number.isInteger(top) || top <= 0) throw new BrowserServiceError(msg('error.segmentInvalid'));
    return this.withSession(id, async session => {
      if (top !== session.frameHeight) throw new BrowserServiceError(msg('error.frameChanged'));
      try {
        const captured = await this.capture(session, top, false);
        return { top, image: captured.image, height: captured.height, documentHeight: captured.documentHeight, map: captured.map, ...(captured.truncated ? { truncated: true } : {}) };
      } catch (error) {
        throw error instanceof BrowserServiceError ? error : cleanError(error, 'action.screenshot');
      }
    });
  }

  async open(options: BrowserOpenOptions): Promise<ScreenFrame> {
    if (!options || typeof options.url !== 'string' || !options.url.trim()) throw new BrowserServiceError(msg('error.targetUrlRequired'));
    if (this.sessions.size + this.openingSessions >= MAX_EDITOR_SESSIONS) throw new BrowserBusyError(msg('error.editorSessionLimit', { count: 2 }));
    this.openingSessions += 1;
    const id = randomUUID();
    let context: BrowserContext | undefined;
    let page: Page | undefined;
    const abort = () => { void context?.close().catch(() => undefined); };
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      options.signal?.throwIfAborted();
      context = await this.createContext(options.cookies, options.url, options.network);
      options.signal?.throwIfAborted();
      page = await context.newPage();
      const tabs = { opening: false };
      // Keep the visual editor focused on one page. Popups are deliberately
      // closed because a separate page would bypass the REST session model.
      // Only a tab the session opens itself (multi-page preview) is kept.
      context.on('page', popup => {
        if (popup === page) return;
        if (tabs.opening) { tabs.opening = false; return; }
        void popup.close().catch(() => undefined);
      });
      await this.preparePage(page, options);
      const pointer = { x: VIEWPORT.width / 2, y: VIEWPORT.height / 2 };
      await page.mouse.move(pointer.x, pointer.y);
      const session: BrowserSession = {
        id, context, page, busy: false, lastUsedAt: Date.now(), pointer, waitMs: boundedWait(options.waitMs), mapKey: `__feedlantern_${randomUUID().replace(/-/g, '')}`,
        sourceUrl: options.url, waitForSelector: options.waitForSelector, network: options.network,
        get openingTab() { return tabs.opening; }, set openingTab(value: boolean) { tabs.opening = value; },
      };
      this.sessions.set(id, session);
      this.scheduleIdle(session);
      return await this.frame(session);
    } catch (error) {
      this.sessions.delete(id);
      if (context) this.activeContexts.delete(context);
      await context?.close().catch(() => undefined);
      throw error instanceof BrowserServiceError ? error : cleanError(error, 'action.openPage');
    } finally {
      options.signal?.removeEventListener('abort', abort);
      this.openingSessions -= 1;
      this.scheduleBrowserIdle();
    }
  }

  async snapshot(id: string): Promise<ScreenFrame> {
    return this.withSession(id, session => this.frame(session));
  }

  async scroll(id: string, deltaY: number, point?: { x: number; y: number }): Promise<ScreenFrame> {
    finiteNumber(deltaY, 'deltaY');
    const boundedDelta = Math.max(-100_000, Math.min(100_000, deltaY));
    return this.withSession(id, async session => {
      const viewport = session.page.viewportSize() ?? VIEWPORT;
      const x = finiteNumber(point?.x ?? viewport.width / 2, 'x');
      const y = finiteNumber(point?.y ?? viewport.height / 2, 'y');
      if (x < 0 || y < 0 || x > viewport.width || y > viewport.height) throw new BrowserServiceError(msg('error.scrollOutside'));
      if (session.pointer?.x !== x || session.pointer?.y !== y) {
        await session.page.mouse.move(x, y);
        session.pointer = { x, y };
      }
      await session.page.mouse.wheel(0, boundedDelta);
      await session.page.waitForTimeout(ACTION_SETTLE_MS);
      return this.frame(session);
    });
  }

  async click(id: string, x: number, y: number): Promise<ScreenFrame> {
    finiteNumber(x, 'x');
    finiteNumber(y, 'y');
    return this.withSession(id, async session => {
      const viewport = session.page.viewportSize() ?? VIEWPORT;
      if (x < 0 || y < 0 || x > viewport.width || y > viewport.height) throw new BrowserServiceError(msg('error.clickOutside'));
      await session.page.mouse.click(x, y);
      session.pointer = { x, y };
      // A click can synchronously start a navigation. Wait briefly for the
      // DOMContentLoaded signal, while leaving long-polling pages responsive.
      await session.page.waitForLoadState('domcontentloaded', { timeout: 2_000 }).catch(() => undefined);
      await session.page.waitForTimeout(ACTION_SETTLE_MS);
      return this.frame(session);
    });
  }

  /**
   * Turn a picked element into a selector. With `request.rules`, the same call
   * also previews the rules with the new selector, saving a second round trip.
   */
  async pick(id: string, request: PickRequest): Promise<PickResult> {
    if (request.node !== undefined) {
      if (!Number.isInteger(request.node) || request.node < 0) throw new BrowserServiceError(msg('error.nodeInvalid'));
    } else {
      finiteNumber(request.x, 'x');
      finiteNumber(request.y, 'y');
    }
    return this.withSession(id, async session => {
      const viewport = session.page.viewportSize() ?? VIEWPORT;
      const frameHeight = session.frameHeight ?? viewport.height;
      let node = request.node;
      if (node === undefined) {
        const x = request.x!, y = request.y!;
        if (x < 0 || y < 0 || x > viewport.width || y > frameHeight) throw new BrowserServiceError(msg('error.pickOutside'));
        if (session.map) {
          node = hitTest(session.map, x, y);
          if (node < 0) throw new BrowserServiceError(msg('error.noElementAtPoint'));
        }
      }
      const { rules, ...rest } = request;
      const pageRequest = { ...rest, ...(node !== undefined ? { node } : {}), frameHeight };
      let result: PickResult;
      try {
        const expression = `(${PICK_SCRIPT})(${JSON.stringify(pageRequest)}, ${JSON.stringify(session.mapKey)})`;
        result = await session.page.evaluate(expression) as RawPickResult;
        if (!result.selector && result.warning) throw new BrowserServiceError(isMessageKey(result.warning) ? { key: result.warning } : rawText(result.warning));
        if (request.target === 'date') {
          const datePreview = await previewDateSelection(session.page, request.itemSelector, result.selector);
          const dateRects = datePreview ? await dateSelectionRects(session.page, request.itemSelector, result.selector, frameHeight) : [];
          result = { ...result, ...(datePreview ? { datePreview, sampleText: datePreview.dateText, ...(dateRects.length ? { rects: dateRects } : {}) } : {}), warning: [result.warning, datePreview ? 'pick.dateExtracted' : 'pick.dateMissing'].filter(Boolean).join(' ') };
        }
      } catch (error) {
        if (error instanceof BrowserServiceError) throw error;
        throw normalizeSelectorError(error, 'action.analyzePick');
      }
      if (rules && request.target !== 'next') {
        const next = { ...rules, [request.target]: result.selector };
        if (next.item && next.title && next.link) {
          try {
            result.items = await extractPage(session.page, next as SelectionRules);
          } catch (error) {
            result.previewError = lt((error instanceof BrowserServiceError ? error : cleanError(error, 'action.extract')).text);
          }
        }
      }
      // The page script and the date preview report message keys.
      if (result.warning) result.warning = result.warning.split(' ').map(key => isMessageKey(key) ? lt({ key }) : key).join(' ');
      return result;
    });
  }

  /** Open the link at a mapped element in this session, then recapture. */
  async follow(id: string, node: number): Promise<ScreenFrame> {
    if (!Number.isInteger(node) || node < 0) throw new BrowserServiceError(msg('error.linkNodeInvalid'));
    return this.withSession(id, async session => {
      const href = session.map ? linkFor(session.map, node) : undefined;
      if (!href) throw new BrowserServiceError(msg('error.notALink'));
      await new NetworkPolicy(policyOptionsFor(this.networkOptions, session.network?.proxy)).assertAllowed(href);
      await this.preparePage(session.page, { url: href, waitMs: session.waitMs, network: session.network && { ...session.network, referer: undefined } });
      return this.frame(session);
    });
  }

  async extract(id: string, rules: SelectionRules): Promise<ExtractedItem[]> {
    return this.withSession(id, async session => {
      try {
        return await extractPage(session.page, rules);
      } catch (error) {
        throw error instanceof BrowserServiceError ? error : cleanError(error, 'action.extract');
      }
    });
  }

  /**
   * Preview a multi-page collection: page 1 is reopened in a separate tab of
   * this session (same context, cookies and network policy) and collected
   * exactly like a background refresh, so the editor's own page stays put.
   */
  async paginate(id: string, rules: SelectionRules, pagination: PaginationRules): Promise<CollectResult> {
    return this.withSession(id, async session => {
      session.openingTab = true;
      let tab: Page | undefined;
      try {
        tab = await session.context.newPage();
        session.openingTab = false;
        // Same context, so the network profile's proxy, User-Agent and headers apply too.
        const options = { url: session.sourceUrl, waitMs: session.waitMs, waitForSelector: session.waitForSelector, network: session.network };
        await this.preparePage(tab, options, true);
        return await this.collect(tab, { ...options, rules, pagination });
      } catch (error) {
        throw error instanceof BrowserServiceError ? error : cleanError(error, 'action.previewPagination');
      } finally {
        session.openingTab = false;
        await tab?.close().catch(() => undefined);
      }
    }, paginated(pagination) ? PAGINATED_OPERATION_TIMEOUT_MS : BROWSER_OPERATION_TIMEOUT_MS);
  }

  /** Page 1 is open in `page`; collect it and any further pages in the same tab. */
  private collect(page: Page, options: BrowserScrapeOptions): Promise<CollectResult> {
    // Every page of a proxied feed resolves names through the same proxy.
    const policy = new NetworkPolicy(policyOptionsFor(this.networkOptions, options.network?.proxy));
    return collectPages(page, {
      rules: options.rules,
      pagination: options.pagination,
      isKnown: options.isKnown,
      signal: options.signal,
      assertAllowed: url => policy.assertAllowed(url),
      load: (url, referer) => this.preparePage(page, { url, waitMs: options.waitMs, waitForSelector: options.waitForSelector }, true, referer),
      settle: async () => {
        const waitMs = boundedWait(options.waitMs);
        if (waitMs > 0) await page.waitForTimeout(waitMs);
        await prepareScrollContent(page);
      },
    });
  }

  async discover(options: BrowserOpenOptions): Promise<{ title: string; detection: DetectionResult }> {
    return this.background(options, async page => ({ title: await page.title(), detection: await (await import('./detection.js')).detectPage(page) }));
  }

  async scrape(options: BrowserScrapeOptions): Promise<ExtractedItem[]> {
    const result = await this.background(options, page => this.collect(page, options), paginated(options.pagination) ? PAGINATED_OPERATION_TIMEOUT_MS : BROWSER_OPERATION_TIMEOUT_MS, SCRAPE_BLOCKED_RESOURCES);
    options.onReport?.(result.report, result.firstPage);
    return result.items;
  }

  private async background<T>(options: BrowserOpenOptions, extract: (page: Page) => Promise<T>, timeoutMs = BROWSER_OPERATION_TIMEOUT_MS, blockResourceTypes?: ReadonlySet<string>): Promise<T> {
    if (this.scrapeSessions >= this.backgroundConcurrency) throw new BrowserBusyError(msg('error.scrapeBusy'));
    this.scrapeSessions += 1;
    let context: BrowserContext | undefined;
    const abort = () => { void context?.close().catch(() => undefined); };
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      options.signal?.throwIfAborted();
      context = await this.createContext(options.cookies, options.url, options.network, blockResourceTypes);
      options.signal?.throwIfAborted();
      const page = await context.newPage();
      let timeout: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          void context?.close().catch(() => undefined);
          reject(new BrowserServiceError(msg('error.scrapeTimeout', { host: hostOf(options.url), seconds: Math.round(timeoutMs / 1000) })));
        }, timeoutMs);
        timeout.unref?.();
      });
      try {
        return await Promise.race([(async () => {
          await this.preparePage(page, options, true);
          return extract(page);
        })(), deadline]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    } catch (error) {
      if (error instanceof BrowserServiceError || error instanceof FetchTimeoutError) throw error;
      throw cleanError(error, 'action.scrape');
    } finally {
      options.signal?.removeEventListener('abort', abort);
      if (context) this.activeContexts.delete(context);
      await context?.close().catch(() => undefined);
      this.scrapeSessions -= 1;
      this.scheduleBrowserIdle();
    }
  }

  async detect(id: string): Promise<DetectionResult> {
    return this.withSession(id, async session => {
      try {
        const module = await import('./detection.js');
        return await module.detectPage(session.page);
      } catch (error) {
        throw cleanError(error, 'action.detect');
      }
    });
  }

  private async closeInternal(id: string, force: boolean): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.busy && !force) throw new BrowserBusyError();
    this.sessions.delete(id);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    this.activeContexts.delete(session.context);
    await session.context.close().catch(() => undefined);
    this.scheduleBrowserIdle();
  }

  async close(id: string): Promise<void> {
    // Explicit user cancellation must release the slot even during a capture.
    await this.closeInternal(id, true);
  }

  async closeEditors(): Promise<void> {
    for (const id of [...this.sessions.keys()]) await this.closeInternal(id, true);
  }

  async dispose(): Promise<void> {
    if (this.disposing) return;
    this.disposing = true;
    if (this.browserIdleTimer) clearTimeout(this.browserIdleTimer);
    await this.browserClosing;
    const pendingBrowser = this.browserPromise;
    const ids = [...this.sessions.keys()];
    for (const id of ids) await this.closeInternal(id, true);
    for (const context of this.activeContexts) {
      this.activeContexts.delete(context);
      await context.close().catch(() => undefined);
    }
    await pendingBrowser?.catch(() => undefined);
    await this.proxy?.close().catch(() => undefined);
    this.proxy = undefined;
    await this.browser?.close().catch(() => undefined);
    this.browser = undefined;
  }
}
