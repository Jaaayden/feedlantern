import { parseDocument } from 'htmlparser2';
import { selectAll, selectOne } from 'css-select';
import type { ExtractedItem, SelectionRules } from '../shared/types.js';
import type { FetchNetworkOptions } from './fetch-options.js';
import { NetworkPolicy } from './network.js';
import { fetchRawBuffer } from './rss-source.js';
import { dateContext, resolveDate } from './dates.js';
import { assertRules, cleanText, ExtractionError, httpUrl } from './extraction.js';
import { msg } from './i18n.js';

type AnyNode = ReturnType<typeof parseDocument>['children'][number];
type ElementNode = Extract<AnyNode, { name: string; children: AnyNode[]; attribs: Record<string, string> }>;

const MAX_ITEMS = 1000;
const MAX_TEXT = 20_000;
const STATIC_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

function isElement(node: unknown): node is ElementNode {
  return !!node && typeof node === 'object' && 'name' in node && 'attribs' in node && 'children' in node;
}

function nodeText(node: AnyNode): string {
  if (node.type === 'text') return node.data;
  if ('children' in node && Array.isArray(node.children)) return node.children.map(nodeText).join('');
  return '';
}

function clippedText(value: string): string {
  return cleanText(value).slice(0, MAX_TEXT);
}

function fieldElement(root: ElementNode, selector: string | undefined): ElementNode | null {
  if (!selector) return null;
  if (selector.trim() === ':scope') return root;
  const matched = selectOne(selector, root.children, { context: root });
  return isElement(matched) ? matched : null;
}

function textOrAttribute(element: ElementNode | null, attributes: readonly string[] = []): string {
  if (!element) return '';
  const text = clippedText(nodeText(element));
  if (text) return text;
  for (const name of attributes) {
    const value = element.attribs?.[name];
    if (value) return clippedText(value);
  }
  return '';
}

function hrefOf(element: ElementNode | null): string | undefined {
  let current: AnyNode | null | undefined = element;
  while (isElement(current)) {
    const own = current.attribs?.href;
    if (own) return own;
    if (current.name === 'a') return undefined;
    current = (current as AnyNode & { parent?: AnyNode | null }).parent;
  }
  return undefined;
}

function imageCandidatesOf(element: ElementNode | null): string[] {
  if (!element) return [];
  const nodes: ElementNode[] = [element];
  const nested = selectOne('img,source', element.children, { context: element });
  if (isElement(nested)) nodes.push(nested);
  const values: string[] = [];
  for (const node of nodes) {
    for (const name of ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-url']) {
      const value = node.attribs?.[name] ?? '';
      if (value && !values.includes(value)) values.push(value);
    }
    const srcset = node.attribs?.srcset;
    if (srcset) {
      for (const candidate of srcset.split(',')) {
        const value = candidate.trim().split(/\s+/)[0];
        if (value && !values.includes(value)) values.push(value);
      }
    }
  }
  return values;
}

function normalizeCharset(raw: string | undefined): string {
  const cleaned = raw?.trim().toLowerCase().replace(/^["']|["']$/g, '') ?? '';
  if (!cleaned || cleaned === 'utf8') return 'utf-8';
  if (cleaned === 'gb2312' || cleaned === 'gb_2312-80') return 'gbk';
  return cleaned;
}

/** Decode an HTML payload using the Content-Type charset or in-document `<meta charset>`. */
export function decodeHtmlBuffer(buffer: Buffer, contentType?: string): string {
  const headerCharset = contentType?.match(/charset=([^;\s"']+)/i)?.[1];
  let charset = headerCharset ? normalizeCharset(headerCharset) : '';
  if (!charset) {
    const head = buffer.subarray(0, 4096).toString('latin1');
    const metaCharset = head.match(/<meta\b[^>]*\bcharset\s*=\s*["']?([a-zA-Z0-9._-]+)/i)?.[1]
      ?? head.match(/<meta\b[^>]*\bcontent\s*=\s*["'][^"']*charset=([a-zA-Z0-9._-]+)/i)?.[1];
    charset = normalizeCharset(metaCharset);
  }
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

/** Extract items directly from raw HTML without Chromium, matching `extractPage` semantics. */
export function extractStaticHtml(html: string, pageUrl: string, rules: SelectionRules, referenceTime = Date.now()): ExtractedItem[] {
  assertRules(rules);
  const dom = parseDocument(html);
  let baseUrl = pageUrl;
  const baseEl = selectOne('base[href]', dom.children);
  if (isElement(baseEl) && baseEl.attribs?.href) {
    const resolvedBase = httpUrl(baseEl.attribs.href, pageUrl);
    if (resolvedBase) baseUrl = resolvedBase;
  }
  if (!/^https?:\/\//i.test(baseUrl)) throw new ExtractionError(msg('extract.notHttp'));

  let matchedItems: AnyNode[];
  try {
    matchedItems = selectAll(rules.item, dom).slice(0, MAX_ITEMS);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ExtractionError(msg('extract.selectorInvalid', { detail: message }));
  }

  let scripts: string[] = [];
  if (rules.date) {
    try {
      const host = new URL(baseUrl);
      if (host.hostname === 'n.mumingfang.com' && /^\/intel\/?$/.test(host.pathname)) {
        scripts = selectAll('script:not([src])', dom)
          .filter(isElement)
          .map(node => nodeText(node).slice(0, 2_000_000))
          .filter(text => text.includes('BOOT'));
      }
    } catch { /* ignore */ }
  }
  const context = rules.date ? dateContext(baseUrl, referenceTime, scripts) : undefined;

  const items: ExtractedItem[] = [];
  for (const rawItem of matchedItems) {
    if (!isElement(rawItem)) continue;
    let titleElement: ElementNode | null;
    let linkElement: ElementNode | null;
    let descriptionElement: ElementNode | null;
    let imageElement: ElementNode | null;
    let dateElement: ElementNode | null;
    try {
      titleElement = fieldElement(rawItem, rules.title);
      linkElement = fieldElement(rawItem, rules.link);
      descriptionElement = fieldElement(rawItem, rules.description);
      imageElement = fieldElement(rawItem, rules.image);
      dateElement = fieldElement(rawItem, rules.date);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ExtractionError(msg('extract.selectorInvalid', { detail: message }));
    }
    const title = textOrAttribute(titleElement, ['alt', 'title', 'aria-label']);
    const link = httpUrl(hrefOf(linkElement), baseUrl);
    const image = imageCandidatesOf(imageElement).map(candidate => httpUrl(candidate, baseUrl)).find(Boolean);
    if (!title || !link) continue;
    const description = descriptionElement ? textOrAttribute(descriptionElement) || undefined : undefined;
    const dateFields = dateElement
      ? {
        datetime: dateElement.attribs?.datetime,
        direct: clippedText(dateElement.children.filter(child => child.type === 'text').map(child => child.data).join(' ')),
        text: clippedText(nodeText(dateElement)),
      }
      : undefined;
    const date = dateFields && context ? resolveDate(dateFields, link, baseUrl, context) : undefined;
    items.push({
      title,
      link,
      ...(description ? { description } : {}),
      ...(image ? { image } : {}),
      ...(date ? { publishedAt: date.publishedAt, publishedAtSource: date.publishedAtSource } : {}),
    });
  }
  if (items.length === 0) throw new ExtractionError(msg('extract.noItems'));
  return items;
}

export interface StaticScrapeOptions {
  url: string;
  rules: SelectionRules;
  signal?: AbortSignal;
  network?: FetchNetworkOptions;
  timeoutSeconds?: number;
}

/** Fetch an HTML page via `NetworkPolicy` and extract items without launching Chromium. */
export async function scrapeStatic(options: StaticScrapeOptions, policy: NetworkPolicy): Promise<ExtractedItem[]> {
  assertRules(options.rules);
  const response = await fetchRawBuffer(options.url, policy, {
    accept: STATIC_ACCEPT,
    acceptEncoding: 'gzip, deflate, br',
    signal: options.signal,
    network: options.network,
    timeoutSeconds: options.timeoutSeconds,
  });
  if (response.status >= 400 || response.status === 0) {
    throw new ExtractionError(msg('extract.domFailed', { detail: `HTTP ${response.status}` }));
  }
  const html = decodeHtmlBuffer(response.body, response.contentType);
  return extractStaticHtml(html, response.url, options.rules);
}

/** True only when static extraction preserves every item, title, description, date and image found by Chromium. */
export function staticParityMatches(browserItems: ExtractedItem[], staticItems: ExtractedItem[], rules: SelectionRules): boolean {
  if (!browserItems.length || staticItems.length !== browserItems.length) return false;
  const staticByLink = new Map(staticItems.map(item => [item.link, item]));
  for (const item of browserItems) {
    const candidate = staticByLink.get(item.link);
    if (!candidate || cleanText(candidate.title) !== cleanText(item.title)) return false;
    if (rules.description && item.description && !candidate.description) return false;
    if (rules.date && item.publishedAt) {
      if (!candidate.publishedAt) return false;
      if (item.publishedAtSource === 'absolute' && candidate.publishedAt !== item.publishedAt) return false;
    }
    if (rules.image && item.image && !candidate.image) return false;
  }
  return true;
}
