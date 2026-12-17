import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { createHash } from 'node:crypto';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { Transform } from 'node:stream';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import sanitizeHtml from 'sanitize-html';
import { NetworkPolicy } from './network.js';
import { scopedHeaders, type FetchNetworkOptions } from './fetch-options.js';
import { openTunnelToAny } from './upstream-proxy.js';
import { hostOf, nonFeedReason, NotAFeedError, withFetchTimeout } from './fetch-errors.js';
import { LocalizedError, msg } from './i18n.js';

/** Raised when the source is too large; a profile's connection test only needs the status. */
class SourceTooLargeError extends LocalizedError {}

/** How long one source fetch (all redirects included) may take. */
export const SOURCE_TIMEOUT_SECONDS = 20;

export interface SourceItem { key: string; title: string; link: string; html: string; image?: string; publishedAt?: string }
export interface SourceResult { title: string; items: SourceItem[]; etag?: string; modified?: string; unchanged?: boolean }
export interface SourceOptions {
  etag?: string; modified?: string; signal?: AbortSignal; network?: FetchNetworkOptions;
  /** Defaults to SOURCE_TIMEOUT_SECONDS; tests use a shorter value. */
  timeoutSeconds?: number;
}
export type SourceFetcher = (url: string, options?: SourceOptions) => Promise<SourceResult>;
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/** Lazy-loading feeds keep the real address in `data-src` or `srcset` and a placeholder (or nothing) in `src`. */
function lazyImageSource(attribs: Record<string, string>): void {
  if (attribs.src && !attribs.src.startsWith('data:')) return;
  const first = (srcset?: string) => srcset?.split(',')[0]?.trim().split(/\s+/)[0];
  const real = attribs['data-src'] || attribs['data-original'] || attribs['data-lazy-src'] || first(attribs.srcset) || first(attribs['data-srcset']);
  if (real) attribs.src = real; else delete attribs.src;
}

export function safeHtml(html: string, base: string): string {
  return sanitizeHtml(html, {
    allowedTags: ['p', 'div', 'span', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'img', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'figure', 'figcaption', 'sup', 'sub'],
    allowedAttributes: { a: ['href', 'title'], img: ['src', 'alt', 'title'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'] },
    allowedSchemes: ['http', 'https'], allowProtocolRelative: false,
    transformTags: {
      '*': (tagName, attribs) => {
        if (tagName === 'img') lazyImageSource(attribs);
        for (const key of ['href', 'src']) if (attribs[key]) {
          try { const url = new URL(attribs[key], base); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) delete attribs[key]; else attribs[key] = url.href; }
          catch { delete attribs[key]; }
        }
        return { tagName, attribs };
      },
    },
  });
}
const list = (value: any): any[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
const valueText = (value: any): string => typeof value === 'string' || typeof value === 'number' ? String(value) : value?.['#text'] ? String(value['#text']) : '';
const plain = (text: string) => sanitizeHtml(text, { allowedTags: [], allowedAttributes: {} }).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

const imageUrl = /\.(?:jpe?g|png|gif|webp|avif|svg|bmp)(?:[?#]|$)/i;
const isImage = (node: any): boolean => {
  const medium = String(node['@_medium'] ?? '').toLowerCase(), type = String(node['@_type'] ?? '').toLowerCase();
  return medium === 'image' || type.startsWith('image/') || (!medium && !type && imageUrl.test(String(node['@_url'] ?? node['@_href'] ?? '')));
};

/**
 * The item's cover image: Media RSS, enclosures and iTunes artwork carry it
 * outside the article body, which the body sanitiser never sees.
 */
function coverImage(row: any, atom: boolean, link: string, html: string): string | undefined {
  const media = [...list(row['media:content']), ...list(row['media:group']).flatMap(group => list(group?.['media:content']))].filter(node => node && typeof node === 'object');
  const thumbnails = [...list(row['media:thumbnail']), ...list(row['media:group']).flatMap(group => list(group?.['media:thumbnail'])), ...media.flatMap(node => list(node['media:thumbnail']))];
  const candidates: unknown[] = [
    ...media.filter(isImage).map(node => node['@_url']),
    ...thumbnails.map(node => node?.['@_url']),
    ...(atom ? list(row.link).filter(l => l?.['@_rel'] === 'enclosure' && isImage(l)).map(l => l['@_href']) : list(row.enclosure).filter(e => e && typeof e === 'object' && isImage(e)).map(e => e['@_url'])),
    ...list(row['itunes:image']).map(node => node?.['@_href']),
    /<img\b[^>]*?\bsrc="([^"]+)"/i.exec(html)?.[1],
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try { const url = new URL(raw.trim(), link); if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href; } catch { /* try the next one */ }
  }
  return undefined;
}

export function parseSource(xml: string, base: string): SourceResult {
  // An HTML page (a bot check, a login page) is named as such before the XML checks below.
  const notFeed = nonFeedReason(xml);
  if (notFeed) throw new NotAFeedError(notFeed);
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(xml) || XMLValidator.validate(xml) !== true) throw new LocalizedError(msg('rss.xmlInvalid'));
  const doc = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: false, htmlEntities: true, stopNodes: ['*.div'] }).parse(xml);
  const atom = !!doc.feed;
  const rdf = doc['rdf:RDF'];
  const channel = atom ? doc.feed : doc.rss?.channel ?? rdf?.channel;
  if (!channel) throw new LocalizedError(msg('rss.notAFeed'));
  const seen = new Set<string>();
  const items: SourceItem[] = [];
  const ordered = list(atom ? channel.entry : rdf ? rdf.item : channel.item).slice(0, 1000);
  for (const row of ordered) {
    const title = (atom && (!row.title?.['@_type'] || row.title['@_type'] === 'text') ? valueText(row.title) : plain(valueText(row.title))).trim();
    if (!title) continue;
    const rawLink = atom ? list(row.link).find(l => !l['@_rel'] || l['@_rel'] === 'alternate')?.['@_href'] : valueText(row.link);
    let link = base;
    try { const candidate = new URL(rawLink || base, base); if (['http:', 'https:'].includes(candidate.protocol) && !candidate.username && !candidate.password) link = candidate.href; } catch { /* use source */ }
    const content = atom ? row.content ?? row.summary : row['content:encoded'] ?? row.description;
    let html = valueText(content);
    if (atom && content?.['@_type'] === 'xhtml') {
      // XHTML is parsed separately to preserve its markup instead of flattening it.
      html = valueText(content.div);
    } else if (atom && (!content?.['@_type'] || content['@_type'] === 'text')) html = sanitizeHtml(html.replaceAll('&', '&amp;').replaceAll('<', '&lt;'), { allowedTags: [] });
    if (html.length > 200_000 || title.length > 20_000) throw new LocalizedError(msg('rss.itemTooLong'));
    html = safeHtml(html, link);
    const sourceId = valueText(atom ? row.id : row.guid ?? row['@_rdf:about']).trim();
    const key = digest(sourceId ? `id:${sourceId}` : rawLink ? `link:${link}` : `content:${title}\n${html}`);
    if (seen.has(key)) continue;
    seen.add(key);
    const date = valueText(atom ? row.published ?? row.updated : row.pubDate ?? row['dc:date']);
    const timestamp = Date.parse(date);
    const image = coverImage(row, atom, link, html);
    items.push({ key, title, link, html, ...(image ? { image } : {}), ...(Number.isFinite(timestamp) ? { publishedAt: new Date(timestamp).toISOString() } : {}) });
  }
  // Most sources are newest-first; valid dates make the initial history limit reliable.
  if (items.every(item => item.publishedAt)) items.sort((a, b) => b.publishedAt!.localeCompare(a.publishedAt!));
  return { title: plain(valueText(channel.title)).trim() || new URL(base).hostname, items: items.slice(0, 100) };
}

export interface RawResponse { status: number; location?: string; body: string; etag?: string; modified?: string; contentType?: string; retryAfter?: string; rateLimit?: string }
export interface RawBufferResponse { status: number; location?: string; body: Buffer; etag?: string; modified?: string; contentType?: string; retryAfter?: string; rateLimit?: string; url: string }

function readResponseBuffer(res: import('node:http').IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const encoding = firstHeader(res.headers['content-encoding'])?.split(',')[0]?.trim().toLowerCase();
    const decoder: Transform | undefined = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip()
      : encoding === 'deflate' ? createInflate()
      : encoding === 'br' ? createBrotliDecompress()
      : undefined;
    const chunks: Buffer[] = [];
    let compressedSize = 0;
    let decodedSize = 0;
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      decoder?.destroy();
      res.destroy();
      reject(error);
    };
    const sizeLimit = () => new SourceTooLargeError(msg('rss.tooLarge', { size: `${Math.round(maxBytes / 1_000_000)} MB` }));
    res.on('error', fail);
    res.on('data', (chunk: Buffer) => {
      compressedSize += chunk.length;
      if (compressedSize > maxBytes) fail(sizeLimit());
    });
    if (decoder) {
      decoder.on('error', fail);
      decoder.on('data', (chunk: Buffer) => {
        decodedSize += chunk.length;
        if (decodedSize > maxBytes) { fail(sizeLimit()); return; }
        chunks.push(chunk);
      });
      decoder.on('end', () => {
        if (!settled) { settled = true; resolve(Buffer.concat(chunks)); }
      });
      res.pipe(decoder);
    } else {
      res.on('data', (chunk: Buffer) => {
        decodedSize += chunk.length;
        if (!settled && decodedSize <= maxBytes) chunks.push(chunk);
      });
      res.on('end', () => {
        if (!settled) { settled = true; resolve(Buffer.concat(chunks)); }
      });
    }
  });
}

/**
 * One HTTP request to the checked address, directly or through the feed's
 * upstream proxy. The proxy address passes the same policy as targets.
 */
async function requestOnceBuffer(url: URL, addresses: readonly string[], policy: NetworkPolicy, headers: Record<string, string>, signal: AbortSignal, network?: FetchNetworkOptions, maxBytes = 5_000_000): Promise<Omit<RawBufferResponse, 'url'>> {
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  let tunnel: Socket | undefined;
  if (network?.proxy) {
    const proxyAddress = await policy.resolveProxy(network.proxy);
    signal.throwIfAborted();
    tunnel = await openTunnelToAny(network.proxy, proxyAddress, addresses, port, signal);
  }
  // A direct connection keeps the previous behaviour: the first checked address.
  const address = addresses[0];
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise<Omit<RawBufferResponse, 'url'>>((resolve, reject) => {
    const connection = tunnel
      ? { createConnection: () => {
        if (url.protocol !== 'https:') { tunnel!.resume(); return tunnel!; }
        const secure = tlsConnect({ socket: tunnel!, servername: isIP(hostname) ? undefined : hostname, ALPNProtocols: ['http/1.1'] });
        tunnel!.resume();
        return secure;
      } }
      : { agent: false as const, family: isIP(address), lookup: (_host: string, _opts: unknown, callback: (error: Error | null, address: string, family: number) => void) => callback(null, address, isIP(address)) };
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      signal, headers, ...connection,
    }, res => {
      void readResponseBuffer(res, maxBytes).then(body => resolve({
        status: res.statusCode ?? 0, location: res.headers.location, body, etag: res.headers.etag, modified: res.headers['last-modified'], contentType: res.headers['content-type'], retryAfter: res.headers['retry-after'], rateLimit: firstHeader(res.headers['x-ratelimit-limit']),
      }), reject);
    });
    request.on('error', error => { tunnel?.destroy(); reject(error); });
    request.end();
  });
}

const firstHeader = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  ]);
}

function requestHeaders(target: string, raw: string, network: FetchNetworkOptions | undefined, accept: string, acceptEncoding = 'identity'): Record<string, string> {
  return {
    accept, 'accept-encoding': acceptEncoding, 'user-agent': network?.userAgent ?? 'FeedLantern/0.3 RSS',
    ...(network?.referer ? { referer: network.referer } : {}),
    // Custom header values may be secrets; a redirect to another site drops them.
    ...scopedHeaders(network, target, raw),
  };
}

export interface RawFetchOptions extends SourceOptions {
  accept: string;
  /** The subscribed address that profile headers are scoped to; defaults to the requested address. */
  scope?: string;
  /** Response size limit; 5 MB by default. */
  maxBytes?: number;
  /** Accept-Encoding header sent on the request (`identity` by default). */
  acceptEncoding?: string;
}

/**
 * One GET through the network policy, the feed's proxy and DNS settings,
 * following up to five redirects. Every connection is pinned to the
 * policy-checked IP. A timeout names the host that did not answer; a caller
 * abort is passed on. Returns the final address with the raw response bytes.
 */
export async function fetchRawBuffer(raw: string, base: NetworkPolicy, options: RawFetchOptions): Promise<RawBufferResponse> {
  // Through a profile proxy, DNS over HTTPS goes through that proxy too.
  const policy = base.forProxy(options.network?.proxy);
  let target = raw;
  return withFetchTimeout(options.timeoutSeconds ?? SOURCE_TIMEOUT_SECONDS, options.signal, () => hostOf(target), !!options.network?.proxy, async signal => {
    for (let redirects = 0; redirects <= 5; redirects++) {
      const { url, address, addresses = [address] } = await abortable(policy.resolveForConnection(target), signal);
      signal.throwIfAborted();
      const headers = { ...requestHeaders(target, options.scope ?? raw, options.network, options.accept, options.acceptEncoding), ...(options.etag ? { 'if-none-match': options.etag } : {}), ...(options.modified ? { 'if-modified-since': options.modified } : {}) };
      const response = await requestOnceBuffer(url, addresses, policy, headers, signal, options.network, options.maxBytes);
      if ([301, 302, 303, 307, 308].includes(response.status) && response.location) { target = new URL(response.location, target).href; continue; }
      return { ...response, url: target };
    }
    throw new LocalizedError(msg('rss.tooManyRedirects'));
  });
}

export async function fetchRaw(raw: string, base: NetworkPolicy, options: RawFetchOptions): Promise<RawResponse & { url: string }> {
  const response = await fetchRawBuffer(raw, base, options);
  return { ...response, body: response.body.toString('utf8') };
}

/**
 * Fetch and parse an RSS or Atom source. An HTML page, a bot check or an
 * unusual 2xx status is reported as such before any XML parsing; XML with
 * entity declarations is still refused by parseSource.
 */
export async function fetchSource(raw: string, base: NetworkPolicy, options: SourceOptions = {}): Promise<SourceResult> {
  const response = await fetchRaw(raw, base, { ...options, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' });
  if (response.status === 304) return { title: '', items: [], unchanged: true };
  const notFeed = nonFeedReason(response.body, response.status, response.contentType);
  if (notFeed) throw new NotAFeedError(notFeed);
  if (response.status !== 200) throw new LocalizedError(msg('rss.httpStatus', { status: String(response.status) }));
  return { ...parseSource(response.body, response.url), etag: response.etag, modified: response.modified };
}

/** One GET with a network profile applied, for the profile's connection test. Redirects are not followed. */
export async function probeTarget(raw: string, base: NetworkPolicy, network: FetchNetworkOptions | undefined, signal?: AbortSignal): Promise<{ status: number }> {
  const policy = base.forProxy(network?.proxy);
  return withFetchTimeout(SOURCE_TIMEOUT_SECONDS, signal, () => hostOf(raw), !!network?.proxy, async combined => {
    const { url, address, addresses = [address] } = await abortable(policy.resolveForConnection(raw), combined);
    const response = await requestOnceBuffer(url, addresses, policy, requestHeaders(raw, raw, network, 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'), combined, network, 1_000_000).catch(error => {
      if (error instanceof SourceTooLargeError) return { status: 200, body: Buffer.alloc(0) } as Omit<RawBufferResponse, 'url'>;
      throw error;
    });
    return { status: response.status };
  });
}
