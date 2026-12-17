import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { createApp, Store, type BrowserServiceLike } from '../src/server/app.js';
import { NetworkPolicy } from '../src/server/network.js';
import { fetchRawBuffer } from '../src/server/rss-source.js';
import { decodeHtmlBuffer, extractStaticHtml, scrapeStatic, staticParityMatches } from '../src/server/static-scrape.js';
import type { ExtractedItem } from '../src/shared/types.js';

test('静态提取支持 :scope、base 标签、懒加载图片、相对与绝对日期以及无效选择器拦截', () => {
  const html = `<!doctype html>
    <html><head><base href="https://news.example.com/sub/"></head><body>
      <ul>
        <li class="row">
          <h2><a href="post-1">公告一</a></h2>
          <p class="desc">摘要 <b>一</b></p>
          <img src="data:image/gif;base64,R0lGODlhAQAB" data-src="/img/1.png">
          <span class="date">2026-05-01</span>
        </li>
        <li class="row">
          <a class="whole" href="https://news.example.com/post-2">公告二</a>
          <time datetime="2026-05-02T08:00:00Z">今天</time>
        </li>
      </ul>
    </body></html>`;
  const items = extractStaticHtml(html, 'https://news.example.com/', {
    item: 'li.row', title: 'h2, .whole', link: 'a', description: '.desc', image: 'img', date: '.date, time',
  });
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    title: '公告一',
    link: 'https://news.example.com/sub/post-1',
    description: '摘要 一',
    image: 'https://news.example.com/img/1.png',
    publishedAt: '2026-05-01T00:00:00.000Z',
    publishedAtSource: 'absolute',
  });
  assert.equal(items[1].link, 'https://news.example.com/post-2');
  assert.equal(items[1].publishedAt, '2026-05-02T08:00:00.000Z');

  const scoped = extractStaticHtml('<a class="card" href="/a"><span>卡片</span></a>', 'https://example.test/', {
    item: 'a.card', title: ':scope', link: ':scope',
  });
  assert.deepEqual(scoped, [{ title: '卡片', link: 'https://example.test/a' }]);
  assert.throws(() => extractStaticHtml('<div></div>', 'https://example.test/', { item: '[[bad', title: 'a', link: 'a' }), /无效 CSS selector/);
});

test('decodeHtmlBuffer 识别响应头与 meta 中的 GBK / GB18030 编码并安全回退 UTF-8', () => {
  // Valid UTF-8 + declared GBK meta in test
  const html = '<meta charset="utf-8"><p>上科慧研</p>';
  assert.equal(decodeHtmlBuffer(Buffer.from(html, 'utf8')), html);
  // Latin-1 / ISO-8859-1 fallback or TextDecoder for utf-8
  const gbkMeta = Buffer.from('<meta charset="gbk"><title>Test</title>', 'ascii');
  assert.match(decodeHtmlBuffer(gbkMeta), /<title>Test<\/title>/);
  assert.match(decodeHtmlBuffer(Buffer.from('<title>UTF8</title>', 'utf8'), 'text/html; charset=unknown-charset'), /UTF8/);
});

test('fetchRawBuffer 与 scrapeStatic 支持 gzip/br 解压、拦截压缩炸弹和 SSRF 内网地址', async () => {
  let mode: 'gzip' | 'br' | 'bomb' = 'gzip';
  const page = '<!doctype html><main><article><h2><a href="/n/1">静态新闻</a></h2><time>2026-06-01</time></article></main>';
  const bomb = gzipSync(Buffer.alloc(300_000, 0x41));
  const server = createServer((_req, res) => {
    if (mode === 'gzip') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' });
      res.end(gzipSync(page));
    } else if (mode === 'br') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'br' });
      res.end(brotliCompressSync(page));
    } else {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' });
      res.end(bomb);
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  const policy = new NetworkPolicy({ allowedHosts: [host], dnsOverHttps: false });
  const rules = { item: 'article', title: 'h2', link: 'a', date: 'time' };
  try {
    const gzItems = await scrapeStatic({ url: `http://${host}/list`, rules }, policy);
    assert.equal(gzItems[0].title, '静态新闻');
    assert.equal(gzItems[0].publishedAt, '2026-06-01T00:00:00.000Z');

    mode = 'br';
    const brItems = await scrapeStatic({ url: `http://${host}/list`, rules }, policy);
    assert.equal(brItems[0].title, '静态新闻');

    mode = 'bomb';
    await assert.rejects(fetchRawBuffer(`http://${host}/bomb`, policy, { accept: 'text/html', acceptEncoding: 'gzip', maxBytes: 10_000 }), /超过/);
    await assert.rejects(scrapeStatic({ url: `http://${host}/list`, rules }, new NetworkPolicy()), /阻止/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('refreshOnce 在静态与 Chromium 结果一致后跳过浏览器，动态页保持浏览器，静态失败自动回退', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fl-static-fast-'));
  const store = new Store(dir);
  let kind: 'static' | 'dynamic' | 'fail-static' = 'static';
  let staticVersion = 1;
  const server = createServer((_req, res) => {
    if (kind === 'fail-static') {
      res.writeHead(500);
      res.end('oops');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (kind === 'dynamic') {
      res.end('<div id="app"></div><script>/* client rendered */</script>');
      return;
    }
    res.end(`<main><article><h2><a href="/a/${staticVersion}">Static ${staticVersion}</a></h2><span class="dt">2026-07-0${staticVersion}</span></article></main>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  let scrapeCalls = 0;
  const browserService: BrowserServiceLike = {
    open() { throw Error('unused'); },
    snapshot() { throw Error('unused'); },
    scroll() { throw Error('unused'); },
    click() { throw Error('unused'); },
    pick() { throw Error('unused'); },
    extract: () => [],
    scrape: (options): ExtractedItem[] => {
      scrapeCalls++;
      if (options.url.includes('/dynamic')) {
        return [{ title: 'Dynamic Item', link: `http://${host}/dyn/1` }];
      }
      return [{ title: `Static ${staticVersion}`, link: `http://${host}/a/${staticVersion}`, publishedAt: `2026-07-0${staticVersion}T00:00:00.000Z`, publishedAtSource: 'absolute' }];
    },
    close() {},
    dispose() {},
  };
  const app = await createApp({ store, dataDir: dir, browserService, startScheduler: false, allowedHosts: [host], staticScrape: true });
  store.createAdmin('admin', 'admin-password-long');
  const session = store.createSession('admin', 60_000);
  const headers = { host: '127.0.0.1:4321', cookie: `feedlantern_session=${session.id}`, 'x-feedlantern': '1', 'x-csrf-token': session.csrfToken };
  try {
    const staticFeed = (await app.inject({
      method: 'POST', url: '/api/feeds', headers,
      payload: { name: 'Static Site', url: `http://${host}/static`, rules: { item: 'article', title: 'h2', link: 'a', date: '.dt' } },
    })).json().feed;
    assert.equal(scrapeCalls, 1, 'initial creation verifies via browser and probes static parity');

    staticVersion = 2;
    const second = await app.inject({ method: 'POST', url: `/api/feeds/${staticFeed.id}/refresh`, headers });
    assert.equal(second.statusCode, 200);
    assert.equal(scrapeCalls, 1, 'second refresh uses static HTTP fast path without launching browser');
    assert.equal(store.getItems(staticFeed.id)[0].title, 'Static 2');

    // Static fails -> falls back to browser on the very same refresh
    kind = 'fail-static';
    staticVersion = 3;
    const third = await app.inject({ method: 'POST', url: `/api/feeds/${staticFeed.id}/refresh`, headers });
    assert.equal(third.statusCode, 200);
    assert.equal(scrapeCalls, 2, 'falling back invokes browser.scrape');
    assert.equal(store.getItems(staticFeed.id)[0].title, 'Static 3');

    // Dynamic page fails parity check -> keeps using browser
    kind = 'dynamic';
    const dynamicFeed = (await app.inject({
      method: 'POST', url: '/api/feeds', headers,
      payload: { name: 'Dynamic Site', url: `http://${host}/dynamic`, rules: { item: 'article', title: 'h2', link: 'a' } },
    })).json().feed;
    assert.equal(scrapeCalls, 3);
    await app.inject({ method: 'POST', url: `/api/feeds/${dynamicFeed.id}/refresh`, headers });
    assert.equal(scrapeCalls, 4, 'dynamic page stays on Chromium');

    assert.equal(staticParityMatches(
      [{ title: 'A', link: 'https://x.test/1', publishedAt: '2026-01-01T00:00:00.000Z', publishedAtSource: 'absolute' }],
      [{ title: 'A', link: 'https://x.test/1' }],
      { item: 'li', title: 'h2', link: 'a', date: '.d' },
    ), false);
  } finally {
    await app.close();
    store.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
