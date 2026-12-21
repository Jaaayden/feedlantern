import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApp, deliverTokenExpiryReminders, Store, type BrowserServiceLike } from '../src/server/app.js';
import { defaultSenders } from '../src/server/notify.js';
import { NetworkPolicy } from '../src/server/network.js';
import { FeedLanternClient } from '../packages/cli/src/client.js';
import { getFeed } from '../packages/cli/src/operations.js';
import { createMcpServer } from '../packages/cli/src/mcp.js';
import type { FeedInput } from '../src/shared/types.js';

const input: FeedInput = {
  name: 'sample',
  url: 'https://example.test/articles',
  rules: { item: 'article', title: 'h2', link: 'a' },
  credentialId: null,
  intervalMinutes: 60,
  waitMs: 0,
};
const item = { title: 'One', link: 'https://example.test/one' };
const frame = (id: string) => ({ sessionId: id, image: '', width: 1, height: 1, viewportHeight: 1, documentHeight: 1, url: input.url, title: 'test' });
const browser: BrowserServiceLike = {
  open: async () => frame(randomUUID()),
  snapshot: async id => frame(id),
  async scroll(id) { return this.snapshot(id); },
  async click(id) { return this.snapshot(id); },
  pick: async () => ({ selector: 'article', rects: [], count: 1, sampleText: '' }),
  extract: async () => [item],
  scrape: async () => [item],
  detect: async () => ({ candidates: [], recommendedId: null, warnings: [] }),
  close: async () => {},
  dispose: async () => {},
};
const cookieHeaders = (store: Store, username: string) => {
  const session = store.createSession(username, 60_000);
  return { host: '127.0.0.1:4321', cookie: `feedlantern_session=${session.id}`, 'x-feedlantern': '1', 'x-csrf-token': session.csrfToken };
};
const bearer = (secret: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${secret}`, ...extra });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'fl-policy-')), store = new Store(dir);
  store.createAdmin('admin', 'admin-password');
  const alice = store.createUser('alice', 'alice-password');
  const bob = store.createUser('bob', 'bob-password');
  const app = await createApp({ store, dataDir: dir, browserService: browser, startScheduler: false });
  const mint = async (username: string, payload: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url: '/api/tokens', headers: cookieHeaders(store, username), payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json() as { token: { id: string; prefix: string; expiresAt: string | null; policy: unknown; effectiveCapabilities: string[] }; secret: string };
  };
  return {
    dir, store, app, alice, bob, mint,
    close: async () => { await app.close(); store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('第一组验收：仅允许刷新 Feed A 的令牌隔离资源、动作、私有链接和全局接口', async () => {
  const t = await setup();
  try {
    const feedA = t.store.createFeed({ ...input, name: 'Feed A' }, t.alice.id).feed;
    const feedB = t.store.createFeed({ ...input, name: 'Feed B' }, t.alice.id).feed;
    const bundleAB = t.store.bundles.create({ name: 'AB', feedIds: [feedA.id, feedB.id], itemLimit: 50 }, t.alice.id).bundle;
    const bundleA = t.store.bundles.create({ name: 'Only A', feedIds: [feedA.id], itemLimit: 50 }, t.alice.id).bundle;

    const refresher = await t.mint('alice', {
      name: 'refresh-a',
      policy: { capabilities: ['feeds:read', 'feeds:refresh', 'feeds:bulk', 'bundles:read'], feedIds: [feedA.id], bundleIds: null, workspaceIds: null },
    });

    // Can list & refresh Feed A, without exposing its private feedUrl.
    const list = await t.app.inject({ url: '/api/feeds', headers: bearer(refresher.secret) });
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json().map((f: { id: string }) => f.id), [feedA.id]);

    const detailA = await t.app.inject({ url: `/api/feeds/${feedA.id}`, headers: bearer(refresher.secret) });
    assert.equal(detailA.statusCode, 200);
    assert.equal(detailA.json().feedUrl, undefined, 'feedUrl must be hidden without links:read');

    const refreshedA = await t.app.inject({ method: 'POST', url: `/api/feeds/${feedA.id}/refresh`, headers: bearer(refresher.secret), payload: {} });
    assert.equal(refreshedA.statusCode, 200);
    assert.equal(refreshedA.json().feedUrl, undefined);

    // Cannot read or refresh Feed B.
    const getB = await t.app.inject({ url: `/api/feeds/${feedB.id}`, headers: bearer(refresher.secret) });
    assert.deepEqual([getB.statusCode, getB.json().code], [403, 'scope_denied']);
    const refB = await t.app.inject({ method: 'POST', url: `/api/feeds/${feedB.id}/refresh`, headers: bearer(refresher.secret), payload: {} });
    assert.deepEqual([refB.statusCode, refB.json().code], [403, 'scope_denied']);

    // Cannot delete, rotate link, or start browser.
    const delA = await t.app.inject({ method: 'DELETE', url: `/api/feeds/${feedA.id}`, headers: bearer(refresher.secret) });
    assert.deepEqual([delA.statusCode, delA.json().code, delA.json().requiredPermission], [403, 'permission_denied', 'feeds:delete']);
    const rotA = await t.app.inject({ method: 'POST', url: `/api/feeds/${feedA.id}/rotate-token`, headers: bearer(refresher.secret), payload: {} });
    assert.deepEqual([rotA.statusCode, rotA.json().code, rotA.json().requiredPermission], [403, 'permission_denied', 'links:rotate']);
    const openB = await t.app.inject({ method: 'POST', url: '/api/browser', headers: bearer(refresher.secret), payload: { url: input.url } });
    assert.deepEqual([openB.statusCode, openB.json().code, openB.json().requiredPermission], [403, 'permission_denied', 'browser:run']);

    // Restricted token cannot access global / account-wide APIs even if requested.
    assert.equal((await t.app.inject({ url: '/api/notifications', headers: bearer(refresher.secret) })).statusCode, 403);
    assert.equal((await t.app.inject({ url: '/api/dashboard', headers: bearer(refresher.secret) })).statusCode, 403);
    assert.equal((await t.app.inject({ method: 'POST', url: '/api/feeds', headers: bearer(refresher.secret), payload: input })).statusCode, 403);

    // Atomic bulk refusal: mixing Feed B refuses the whole batch BEFORE touching Feed A.
    const mixedBulk = await t.app.inject({ method: 'POST', url: '/api/feeds/bulk', headers: bearer(refresher.secret), payload: { ids: [feedA.id, feedB.id], action: 'refresh' } });
    assert.deepEqual([mixedBulk.statusCode, mixedBulk.json().code], [403, 'scope_denied']);
    assert.equal(t.store.history.list(feedA.id).logs.length, 1, 'Feed A must not have been refreshed a second time by the rejected bulk request');

    // Bulk copy requires links:read.
    const copyBulk = await t.app.inject({ method: 'POST', url: '/api/feeds/bulk', headers: bearer(refresher.secret), payload: { ids: [feedA.id], action: 'copy' } });
    assert.deepEqual([copyBulk.statusCode, copyBulk.json().code, copyBulk.json().requiredPermission], [403, 'permission_denied', 'links:read']);

    // Bundle filtering: bundle containing Feed B is hidden and rejected; bundle A hides bundleUrl.
    const bundles = await t.app.inject({ url: '/api/bundles', headers: bearer(refresher.secret) });
    assert.equal(bundles.statusCode, 200);
    assert.deepEqual(bundles.json().map((b: { bundle: { id: string } }) => b.bundle.id), [bundleA.id]);
    assert.equal(bundles.json()[0].bundleUrl, undefined, 'bundleUrl must be hidden without links:read');
    const getAB = await t.app.inject({ url: `/api/bundles/${bundleAB.id}`, headers: bearer(refresher.secret) });
    assert.deepEqual([getAB.statusCode, getAB.json().code], [403, 'scope_denied']);
  } finally { await t.close(); }
});

test('工作区范围：管理员细粒度令牌默认仅本人工作区，显式指定后才可跨工作区', async () => {
  const t = await setup();
  try {
    const bobFeed = t.store.createFeed({ ...input, name: 'Bob feed' }, t.bob.id).feed;
    const ownOnly = await t.mint('admin', { name: 'admin-own', policy: { capabilities: ['feeds:read'], feedIds: null, bundleIds: null, workspaceIds: null } });
    const cross = await t.mint('admin', { name: 'admin-bob', policy: { capabilities: ['feeds:read'], feedIds: null, bundleIds: null, workspaceIds: [t.bob.id] } });

    const denied = await t.app.inject({ url: '/api/feeds', headers: bearer(ownOnly.secret, { 'x-feedlantern-user': t.bob.id }) });
    assert.deepEqual([denied.statusCode, denied.json().code], [403, 'scope_denied']);

    const allowed = await t.app.inject({ url: '/api/feeds', headers: bearer(cross.secret, { 'x-feedlantern-user': t.bob.id }) });
    assert.equal(allowed.statusCode, 200);
    assert.deepEqual(allowed.json().map((f: { id: string }) => f.id), [bobFeed.id]);

    // Non-admin cannot mint a policy targeting another user's workspace.
    const badMint = await t.app.inject({ method: 'POST', url: '/api/tokens', headers: cookieHeaders(t.store, 'alice'), payload: { name: 'bad', policy: { capabilities: ['feeds:read'], workspaceIds: [t.bob.id] } } });
    assert.equal(badMint.statusCode, 403);
  } finally { await t.close(); }
});

test('生命周期：编辑、暂停/恢复、宽限轮换、改权限终止宽限、审计留存与到期提醒', async () => {
  const t = await setup();
  try {
    const aliceCookie = cookieHeaders(t.store, 'alice');
    const created = await t.mint('alice', {
      name: 'lifecycle',
      description: 'daily bot',
      expiresInDays: 5,
      remindDays: 7,
      policy: { capabilities: ['feeds:read'], feedIds: null, bundleIds: null, workspaceIds: null },
    });

    // Pause blocks access; resume restores it.
    assert.equal((await t.app.inject({ method: 'PATCH', url: `/api/tokens/${created.token.id}`, headers: aliceCookie, payload: { enabled: false } })).statusCode, 200);
    assert.equal((await t.app.inject({ url: '/api/feeds', headers: bearer(created.secret) })).statusCode, 401);
    assert.equal((await t.app.inject({ method: 'PATCH', url: `/api/tokens/${created.token.id}`, headers: aliceCookie, payload: { enabled: true } })).statusCode, 200);
    assert.equal((await t.app.inject({ url: '/api/feeds', headers: bearer(created.secret) })).statusCode, 200);

    // Rotate with 1-hour grace period: both old and new work.
    const rotated = await t.app.inject({ method: 'POST', url: `/api/tokens/${created.token.id}/rotate`, headers: aliceCookie, payload: { graceSeconds: 3600 } });
    assert.equal(rotated.statusCode, 200);
    const nextSecret = rotated.json().secret as string;
    assert.equal((await t.app.inject({ url: '/api/feeds', headers: bearer(created.secret) })).statusCode, 200);
    assert.equal((await t.app.inject({ url: '/api/feeds', headers: bearer(nextSecret) })).statusCode, 200);

    // Changing policy immediately terminates the rotation grace period for the old secret.
    const narrowed = await t.app.inject({
      method: 'PATCH',
      url: `/api/tokens/${created.token.id}`,
      headers: aliceCookie,
      payload: { policy: { capabilities: ['feeds:read', 'feeds:logs'] } },
    });
    assert.equal(narrowed.statusCode, 200);
    assert.equal(narrowed.json().rotatingUntil, null);
    assert.equal((await t.app.inject({ url: '/api/feeds', headers: bearer(created.secret) })).statusCode, 401);
    assert.equal((await t.app.inject({ url: '/api/feeds', headers: bearer(nextSecret) })).statusCode, 200);

    // Expiry reminders are sent once per expiry window and never include secrets.
    t.store.setBark(t.alice.id, { ...t.store.getBark(t.alice.id), enabled: true, url: 'https://api.day.app/testkey/' });
    const sent: string[] = [];
    const mockSenders = { ...defaultSenders, bark: async (_cfg: { url: string }, msg: { body: string }) => { sent.push(msg.body); } };
    const firstSweep = await deliverTokenExpiryReminders(t.store, mockSenders, () => new NetworkPolicy({ allowedHosts: ['api.day.app'] }), 'http://127.0.0.1:4321');
    assert.equal(firstSweep, 1);
    assert.equal(sent.length, 1);
    assert.ok(!sent[0].includes(nextSecret));
    const secondSweep = await deliverTokenExpiryReminders(t.store, mockSenders, () => new NetworkPolicy({ allowedHosts: ['api.day.app'] }), 'http://127.0.0.1:4321');
    assert.equal(secondSweep, 0);

    // Extending expiry resets reminder status.
    assert.equal((await t.app.inject({ method: 'PATCH', url: `/api/tokens/${created.token.id}`, headers: aliceCookie, payload: { expiresInDays: 3 } })).statusCode, 200);
    const thirdSweep = await deliverTokenExpiryReminders(t.store, mockSenders, () => new NetworkPolicy({ allowedHosts: ['api.day.app'] }), 'http://127.0.0.1:4321');
    assert.equal(thirdSweep, 1);

    // Audit records survive revocation and never contain secrets.
    assert.equal((await t.app.inject({ method: 'DELETE', url: `/api/tokens/${created.token.id}`, headers: aliceCookie })).statusCode, 200);
    const audit = await t.app.inject({ url: '/api/tokens/audit', headers: aliceCookie });
    assert.equal(audit.statusCode, 200);
    const actions = (audit.json().items as Array<{ action: string }>).map(entry => entry.action);
    assert.ok(actions.includes('created') && actions.includes('rotated') && actions.includes('revoked') && actions.includes('expiry_reminded'));
    assert.ok(!audit.body.includes(created.secret) && !audit.body.includes(nextSecret));
  } finally { await t.close(); }
});

test('浏览器会话归属隔离：其他令牌不能操控或关闭他人打开的会话', async () => {
  const t = await setup();
  try {
    const t1 = await t.mint('alice', { name: 'b1', policy: { capabilities: ['browser:run'] } });
    const t2 = await t.mint('alice', { name: 'b2', policy: { capabilities: ['browser:run'] } });
    const opened = await t.app.inject({ method: 'POST', url: '/api/browser', headers: bearer(t1.secret), payload: { url: input.url } });
    assert.equal(opened.statusCode, 200);
    const sessionId = opened.json().sessionId as string;

    assert.equal((await t.app.inject({ url: `/api/browser/${sessionId}`, headers: bearer(t2.secret) })).statusCode, 404);
    assert.equal((await t.app.inject({ method: 'DELETE', url: `/api/browser/${sessionId}`, headers: bearer(t2.secret) })).statusCode, 404);
    assert.equal((await t.app.inject({ url: `/api/browser/${sessionId}`, headers: bearer(t1.secret) })).statusCode, 200);

    // Pausing t1 closes its session immediately.
    assert.equal((await t.app.inject({ method: 'PATCH', url: `/api/tokens/${t1.token.id}`, headers: cookieHeaders(t.store, 'alice'), payload: { enabled: false } })).statusCode, 200);
    assert.equal((await t.app.inject({ method: 'PATCH', url: `/api/tokens/${t1.token.id}`, headers: cookieHeaders(t.store, 'alice'), payload: { enabled: true } })).statusCode, 200);
    assert.equal((await t.app.inject({ url: `/api/browser/${sessionId}`, headers: bearer(t1.secret) })).statusCode, 404);
  } finally { await t.close(); }
});

test('迁移 25 -> 26 保留旧令牌契约且不扩权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fl-mig26-'));
  try {
    let store = new Store(dir);
    store.createAdmin('admin', 'admin-password');
    const created = store.tokens.create('admin', { name: 'legacy', scope: 'read', expiresAt: null });
    store.close();

    const db = new DatabaseSync(join(dir, 'app.db'));
    db.exec('DROP TABLE api_token_audit; DROP INDEX IF EXISTS api_tokens_prev_hash;');
    for (const col of ['description', 'policy_json', 'enabled', 'remind_days', 'reminded_at', 'previous_token_hash', 'rotating_until', 'last_ip', 'request_count']) {
      db.exec(`ALTER TABLE api_tokens DROP COLUMN ${col};`);
    }
    db.exec('PRAGMA user_version = 25;');
    db.close();

    store = new Store(dir);
    const app = await createApp({ store, dataDir: dir, browserService: browser, startScheduler: false });
    try {
      const upgraded = store.tokens.find(created.secret);
      assert.ok(upgraded);
      assert.equal(upgraded.policy, null);
      assert.equal(upgraded.scope, 'read');
      assert.equal(upgraded.enabled, true);
      const write = await app.inject({ method: 'POST', url: '/api/feeds', headers: bearer(created.secret), payload: input });
      assert.deepEqual([write.statusCode, write.json().code], [403, 'token_read_only']);
    } finally {
      await app.close();
      store.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI 安全处理缺失 feedUrl 并透传 requiredPermission；MCP 按细粒度能力隐藏工具', async () => {
  const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (init?.method !== 'DELETE' && target.endsWith('/api/feeds/f1')) {
      return new Response(JSON.stringify({ feed: { id: 'f1', name: 'A' }, items: [], outputStatus: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ code: 'permission_denied', requiredPermission: 'feeds:delete', error: '缺少权限' }), { status: 403, headers: { 'content-type': 'application/json' } });
  };
  const client = new FeedLanternClient({ url: 'https://feeds.example.test', token: `fl_${'a'.repeat(43)}`, fetch: fakeFetch as typeof fetch });
  const detail = await getFeed(client, 'f1');
  assert.equal(detail.feedUrl, null);
  assert.equal(detail.feedUrls, null);
  await assert.rejects(() => client.deleteFeed('f1'), (err: { code?: string; requiredPermission?: string; exitCode?: number }) => {
    assert.equal(err.code, 'permission_denied');
    assert.equal(err.requiredPermission, 'feeds:delete');
    assert.equal(err.exitCode, 3);
    return true;
  });

  const server = createMcpServer({ connection: { url: 'https://feeds.example.test', token: `fl_${'a'.repeat(43)}`, profile: 'default', configPath: '', sources: { url: 'env', token: 'env' } }, readOnly: false, capabilities: ['feeds:read', 'feeds:refresh'] });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'policy-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  try {
    const names = (await mcpClient.listTools()).tools.map(tool => tool.name);
    assert.ok(names.includes('whoami') && names.includes('feeds_list') && names.includes('feed_refresh'));
    assert.ok(!names.includes('feed_delete') && !names.includes('detect_feed') && !names.includes('bundles_list'));
  } finally {
    await Promise.all([mcpClient.close(), server.close()]);
  }
});

test('后台导入任务在执行前复核令牌状态：暂停令牌后停止未执行条目并中止运行中条目', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fl-bg-token-'));
  const store = new Store(dir);
  store.createAdmin('admin', 'admin-password');
  const alice = store.createUser('alice', 'alice-password');
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>(resolve => { startedFirst = resolve; });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const visited: string[] = [];
  const slowBrowser: BrowserServiceLike = {
    ...browser,
    async discover(options) {
      visited.push(options.url);
      if (visited.length === 1) {
        startedFirst();
        await Promise.race([
          firstGate,
          new Promise<void>(resolve => options.signal?.addEventListener('abort', () => resolve(), { once: true })),
        ]);
      }
      return { title: 't', detection: { candidates: [], recommendedId: null, warnings: [] } };
    },
  };
  const app = await createApp({ store, dataDir: dir, browserService: slowBrowser, startScheduler: false, backgroundConcurrency: 1 });
  try {
    const aliceCookie = cookieHeaders(store, 'alice');
    const minted = await app.inject({
      method: 'POST', url: '/api/tokens', headers: aliceCookie,
      payload: { name: 'importer', policy: { capabilities: ['jobs:read', 'jobs:write'], feedIds: null, bundleIds: null, workspaceIds: null } },
    });
    assert.equal(minted.statusCode, 200);
    const { token, secret } = minted.json() as { token: { id: string }; secret: string };

    const created = await app.inject({
      method: 'POST', url: '/api/import-jobs', headers: bearer(secret),
      payload: { entries: [{ url: 'https://example.test/one' }, { url: 'https://example.test/two' }], sourceType: 'website' },
    });
    assert.equal(created.statusCode, 200, created.body);
    const jobId = created.json().id as string;

    await firstStarted;
    const paused = await app.inject({ method: 'PATCH', url: `/api/tokens/${token.id}`, headers: aliceCookie, payload: { enabled: false } });
    assert.equal(paused.statusCode, 200);
    releaseFirst();
    await new Promise(resolve => setTimeout(resolve, 150));

    assert.equal(visited.length, 1, 'second queued entry must not run after token is paused');
    const job = store.listImportJobs(alice.id).find(j => j.id === jobId)!;
    assert.ok(job.entries.every(e => e.state === 'queued' || e.state === 'running'));
    assert.equal(store.listFeeds(alice.id).length, 0);
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
