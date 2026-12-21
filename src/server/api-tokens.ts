import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  effectiveCapabilities,
  parseStoredTokenPolicy,
  policyEquals,
  type Capability,
  type TokenPolicy,
} from '../shared/token-policy.js';
import type {
  ApiTokenAuditAction,
  ApiTokenAuditEntry,
  ApiTokenScope,
  ApiTokenSummary,
  UserSummary,
} from '../shared/types.js';

/** Personal access tokens look like `fl_` followed by 43 base64url characters. */
export const API_TOKEN_PREFIX = 'fl_';
const TOKEN_PATTERN = /^fl_[A-Za-z0-9_-]{43}$/;
/** Characters of the secret kept in clear so people can tell tokens apart. */
const DISPLAY_LENGTH = API_TOKEN_PREFIX.length + 8;
export const API_TOKEN_LIMIT_PER_USER = 50;
export const API_TOKEN_MAX_DAYS = 3650;
export const API_TOKEN_MAX_REMIND_DAYS = 90;
export const API_TOKEN_GRACE_OPTIONS = [0, 3600, 86400] as const;
const AUDIT_LIMIT_PER_USER = 500;
const TOUCH_INTERVAL_MS = 60_000;
/** Expired tokens stay listed for a while so their owner can see what stopped working. */
const EXPIRED_RETENTION_MS = 30 * 24 * 60 * 60_000;

export const API_TOKEN_POLICY_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: 'description', ddl: "description TEXT NOT NULL DEFAULT ''" },
  { name: 'policy_json', ddl: 'policy_json TEXT' },
  { name: 'enabled', ddl: 'enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1))' },
  { name: 'remind_days', ddl: 'remind_days INTEGER' },
  { name: 'reminded_at', ddl: 'reminded_at TEXT' },
  { name: 'previous_token_hash', ddl: 'previous_token_hash TEXT' },
  { name: 'rotating_until', ddl: 'rotating_until TEXT' },
  { name: 'last_ip', ddl: 'last_ip TEXT' },
  { name: 'request_count', ddl: 'request_count INTEGER NOT NULL DEFAULT 0' },
];

export const API_TOKEN_AUDIT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS api_token_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL,
    token_id TEXT NOT NULL,
    token_name TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    action TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS api_token_audit_user ON api_token_audit(user_id, id DESC);
  CREATE INDEX IF NOT EXISTS api_tokens_prev_hash ON api_tokens(previous_token_hash) WHERE previous_token_hash IS NOT NULL;
`;

/**
 * Routes a token can never call, in `METHOD /path` form (Fastify path syntax).
 * They stay usable from a signed-in browser session only: signing in and out,
 * passwords, backups, account management, and managing tokens themselves.
 */
export const SESSION_ONLY_ROUTES: readonly string[] = [
  'POST /api/auth/setup',
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'POST /api/auth/password',
  'PUT /api/auth/locale',
  'POST /api/backups/export',
  'POST /api/backups/preview',
  'POST /api/backups/restore',
  'GET /api/backups/config',
  'POST /api/backups/config',
  'POST /api/users',
  'PATCH /api/users/:id',
  'POST /api/users/:id/password',
  'DELETE /api/users/:id',
  'GET /api/tokens',
  'GET /api/tokens/audit',
  'POST /api/tokens',
  'PATCH /api/tokens/:id',
  'POST /api/tokens/:id/rotate',
  'DELETE /api/tokens/:id',
  'GET /api/tokens/:id/logs',
];
const sessionOnly = new Set(SESSION_ONLY_ROUTES);

/** Routes accessible exclusively with a Bearer token (self-inspection). */
export const TOKEN_SELF_ROUTES: readonly string[] = [
  'GET /api/tokens/current',
  'GET /api/tokens/current/logs',
];
const tokenSelfRoutes = new Set(TOKEN_SELF_ROUTES);

/** Public routes requiring no authentication. */
export const PUBLIC_ROUTES: readonly string[] = [
  'GET /api/auth/status',
  'GET /api/openapi.json',
];
const publicRoutes = new Set(PUBLIC_ROUTES);

/**
 * Explicit capability mapping for every non-public, non-session-only,
 * non-token-self `/api/*` route. Fine-grained tokens fail closed when a route
 * is not listed here.
 */
export const ROUTE_CAPABILITIES: Readonly<Record<string, Capability>> = {
  // Feeds
  'GET /api/feeds': 'feeds:read',
  'POST /api/feeds': 'feeds:write',
  'POST /api/feeds/bulk': 'feeds:bulk',
  'GET /api/feeds/:id': 'feeds:read',
  'PUT /api/feeds/:id': 'feeds:write',
  'PATCH /api/feeds/:id': 'feeds:write',
  'DELETE /api/feeds/:id': 'feeds:delete',
  'POST /api/feeds/:id/refresh': 'feeds:refresh',
  'POST /api/feeds/:id/toggle': 'feeds:write',
  'POST /api/feeds/:id/rotate-token': 'links:rotate',
  'GET /api/feeds/:id/logs': 'feeds:logs',
  'GET /api/feeds/:id/translation/progress': 'feeds:read',
  'GET /api/translation/providers': 'feeds:read',
  'POST /api/feeds/:id/translation/retry': 'translations:run',
  'POST /api/feeds/:id/output-preview': 'preview:run',
  'POST /api/feeds/:id/health/redetect': 'preview:run',
  'POST /api/feeds/:id/health/preview': 'preview:run',
  'POST /api/feeds/:id/health/ignore': 'feeds:write',
  'POST /api/feeds/:id/pubmed-check': 'preview:run',
  'POST /api/feeds/:id/pubmed-convert': 'feeds:write',
  'POST /api/rss/preview': 'preview:run',
  'POST /api/pubmed/preview': 'preview:run',
  // Bundles
  'GET /api/bundles': 'bundles:read',
  'POST /api/bundles': 'bundles:write',
  'POST /api/bundles/preview': 'preview:run',
  'GET /api/bundles/:id': 'bundles:read',
  'GET /api/bundles/:id/preview': 'bundles:read',
  'PUT /api/bundles/:id': 'bundles:write',
  'POST /api/bundles/:id/feeds': 'bundles:write',
  'POST /api/bundles/:id/rotate-token': 'links:rotate',
  'DELETE /api/bundles/:id': 'bundles:delete',
  // Credentials
  'GET /api/credentials': 'credentials:read',
  'POST /api/credentials': 'credentials:write',
  'PUT /api/credentials/:id': 'credentials:write',
  'DELETE /api/credentials/:id': 'credentials:write',
  // Network profiles
  'GET /api/network-profiles': 'network:read',
  'POST /api/network-profiles': 'network:write',
  'PUT /api/network-profiles/:id': 'network:write',
  'DELETE /api/network-profiles/:id': 'network:write',
  'POST /api/network-profiles/:id/test': 'network:write',
  // Notifications
  'GET /api/notifications': 'notifications:read',
  'PUT /api/notifications': 'notifications:write',
  'POST /api/notifications/test': 'notifications:test',
  'GET /api/notifications/bark': 'notifications:read',
  'PUT /api/notifications/bark': 'notifications:write',
  'POST /api/notifications/bark/test': 'notifications:test',
  'POST /api/settings/bark/test': 'notifications:test',
  // Dashboard / statistics
  'GET /api/dashboard': 'statistics:read',
  // Import jobs & PubMed checks
  'GET /api/import-jobs': 'jobs:read',
  'POST /api/import-jobs': 'jobs:write',
  'POST /api/import-jobs/:id/:action': 'jobs:write',
  'GET /api/pubmed-checks/latest': 'jobs:read',
  'GET /api/pubmed-checks/:jobId': 'jobs:read',
  'POST /api/pubmed-checks': 'jobs:write',
  'POST /api/pubmed-checks/:jobId/cancel': 'jobs:write',
  'POST /api/pubmed-checks/:jobId/retry': 'jobs:write',
  'POST /api/pubmed-checks/:jobId/convert': 'jobs:write',
  // Settings & admin read views
  'GET /api/settings': 'settings:read',
  'PUT /api/settings': 'settings:write',
  'GET /api/settings/ncbi/status': 'settings:read',
  'POST /api/settings/ncbi/test': 'settings:write',
  'POST /api/settings/translation/test': 'settings:write',
  'GET /api/users': 'settings:read',
  'GET /api/users/:id/deletion-preview': 'settings:read',
  // Interactive browser
  'POST /api/browser': 'browser:run',
  'GET /api/browser/:id': 'browser:run',
  'DELETE /api/browser/:id': 'browser:run',
  'POST /api/browser/:id/scroll': 'browser:run',
  'POST /api/browser/:id/click': 'browser:run',
  'POST /api/browser/:id/pick': 'browser:run',
  'POST /api/browser/:id/segment': 'browser:run',
  'POST /api/browser/:id/follow': 'browser:run',
  'POST /api/browser/:id/preview': 'browser:run',
  'POST /api/browser/:id/detect': 'browser:run',
};

const routeKey = (method: string, route: string) => `${method === 'HEAD' ? 'GET' : method} ${route}`;

export function tokenAllowedRoute(method: string, route: string): boolean {
  return !sessionOnly.has(routeKey(method, route));
}

export function isPublicRoute(method: string, route: string): boolean {
  return publicRoutes.has(routeKey(method, route));
}

export function isTokenSelfRoute(method: string, route: string): boolean {
  return tokenSelfRoutes.has(routeKey(method, route));
}

export function routeCapability(method: string, route: string): Capability | null {
  return ROUTE_CAPABILITIES[routeKey(method, route)] ?? null;
}

export const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface ApiTokenOwner {
  tokenId: string;
  name: string;
  prefix: string;
  userId: string;
  username: string;
  role: UserSummary['role'];
  scope: ApiTokenScope;
  policy: TokenPolicy | null;
  enabled: boolean;
  expiresAt: string | null;
  rotatingUntil: string | null;
}

export interface DueExpiryReminder {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  expiresAt: string;
  remindDays: number;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function summary(row: Record<string, unknown>, role?: UserSummary['role']): ApiTokenSummary {
  const scope: ApiTokenScope = row.scope === 'write' ? 'write' : 'read';
  const policy = parseStoredTokenPolicy(row.policy_json);
  const enabled = row.enabled === undefined || row.enabled === null ? true : Boolean(row.enabled);
  const effectiveRole: UserSummary['role'] = role ?? (row.user_role === 'admin' ? 'admin' : 'user');
  const rotatingUntil = row.rotating_until ? String(row.rotating_until) : null;
  const activeRotating = rotatingUntil && Date.parse(rotatingUntil) > Date.now() ? rotatingUntil : null;
  return {
    id: String(row.id),
    name: String(row.name),
    scope,
    prefix: String(row.prefix),
    createdAt: String(row.created_at),
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    description: typeof row.description === 'string' ? row.description : '',
    enabled,
    policy,
    effectiveCapabilities: effectiveCapabilities(effectiveRole, scope, policy),
    remindDays: row.remind_days === undefined || row.remind_days === null ? null : Number(row.remind_days),
    rotatingUntil: activeRotating,
    lastIp: row.last_ip ? String(row.last_ip) : null,
    requestCount: Number(row.request_count ?? 0),
  };
}

function describePolicyChange(prev: TokenPolicy | null, next: TokenPolicy | null): string {
  if (!prev && next) return `migrated to policy (${next.capabilities.length} capabilities)`;
  if (prev && !next) return 'reset to legacy scope';
  if (!prev || !next) return '';
  const parts: string[] = [];
  if (JSON.stringify(prev.capabilities) !== JSON.stringify(next.capabilities)) {
    parts.push(`capabilities=${next.capabilities.length}`);
  }
  if (JSON.stringify(prev.feedIds) !== JSON.stringify(next.feedIds)) {
    parts.push(`feeds=${next.feedIds === null ? 'all' : next.feedIds.length}`);
  }
  if (JSON.stringify(prev.bundleIds) !== JSON.stringify(next.bundleIds)) {
    parts.push(`bundles=${next.bundleIds === null ? 'all' : next.bundleIds.length}`);
  }
  if (JSON.stringify(prev.workspaceIds) !== JSON.stringify(next.workspaceIds)) {
    parts.push(`workspaces=${next.workspaceIds === null ? 'own' : next.workspaceIds.length}`);
  }
  return parts.join(', ');
}

/**
 * Stores only a SHA-256 digest of each token. Tokens carry 256 random bits, so
 * a fast digest is enough; the plain value is returned once, on creation or rotation.
 */
export class ApiTokens {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private recordAudit(
    userId: string,
    actorId: string,
    tokenId: string,
    tokenName: string,
    tokenPrefix: string,
    action: ApiTokenAuditAction,
    detail = '',
    at = new Date().toISOString(),
  ): void {
    this.db.prepare(
      'INSERT INTO api_token_audit(user_id,actor_id,token_id,token_name,token_prefix,action,summary,at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(userId, actorId, tokenId, tokenName.slice(0, 100), tokenPrefix.slice(0, 20), action, detail.slice(0, 300), at);
    this.db.prepare(
      `DELETE FROM api_token_audit WHERE user_id=? AND id <= (SELECT id FROM api_token_audit WHERE user_id=? ORDER BY id DESC LIMIT 1 OFFSET ${AUDIT_LIMIT_PER_USER})`,
    ).run(userId, userId);
  }

  create(
    userId: string,
    input: {
      name: string;
      scope: ApiTokenScope;
      expiresAt: string | null;
      description?: string;
      policy?: TokenPolicy | null;
      remindDays?: number | null;
    },
    actorId = userId,
  ): { token: ApiTokenSummary; secret: string } {
    const secret = `${API_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const id = `tok_${randomBytes(12).toString('hex')}`;
    const prefix = secret.slice(0, DISPLAY_LENGTH);
    const now = new Date().toISOString();
    const policy = input.policy ?? null;
    const scope: ApiTokenScope = policy ? 'write' : input.scope;
    const description = (input.description ?? '').trim();
    const remindDays = input.remindDays ?? null;
    this.db.prepare(
      `INSERT INTO api_tokens(id,user_id,name,description,token_hash,prefix,scope,policy_json,enabled,remind_days,created_at,expires_at)
       VALUES (?,?,?,?,?,?,?,?,1,?,?,?)`,
    ).run(
      id, userId, input.name, description, digest(secret), prefix, scope,
      policy ? JSON.stringify(policy) : null, remindDays, now, input.expiresAt,
    );
    const detail = policy
      ? `policy (${policy.capabilities.length} capabilities, feeds=${policy.feedIds === null ? 'all' : policy.feedIds.length}, bundles=${policy.bundleIds === null ? 'all' : policy.bundleIds.length})`
      : `legacy ${scope}`;
    this.recordAudit(userId, actorId, id, input.name, prefix, 'created', detail, now);
    const row = this.db.prepare('SELECT t.*, u.role AS user_role FROM api_tokens t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(id)!;
    return { token: summary(row), secret };
  }

  count(userId: string): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS c FROM api_tokens WHERE user_id=?').get(userId) as { c: number }).c);
  }

  list(userId: string): ApiTokenSummary[] {
    return this.db.prepare(
      'SELECT t.*, u.role AS user_role FROM api_tokens t JOIN users u ON u.id=t.user_id WHERE t.user_id=? ORDER BY t.created_at DESC, t.id',
    ).all(userId).map(row => summary(row));
  }

  get(userId: string, id: string): ApiTokenSummary | null {
    const row = this.db.prepare(
      'SELECT t.*, u.role AS user_role FROM api_tokens t JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.user_id=?',
    ).get(id, userId) as Record<string, unknown> | undefined;
    return row ? summary(row) : null;
  }

  /** Resolves a token by ID for background authorization re-checks. Returns null if revoked, disabled, expired, or owner disabled. */
  getActiveById(id: string, now = Date.now()): ApiTokenOwner | null {
    const row = this.db.prepare(
      'SELECT t.*, u.username, u.role FROM api_tokens t JOIN users u ON u.id=t.user_id WHERE t.id=? AND u.enabled=1 AND t.enabled=1',
    ).get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (row.expires_at && Date.parse(String(row.expires_at)) <= now) return null;
    const rotatingUntil = row.rotating_until ? String(row.rotating_until) : null;
    return {
      tokenId: String(row.id),
      name: String(row.name),
      prefix: String(row.prefix),
      userId: String(row.user_id),
      username: String(row.username),
      role: row.role as UserSummary['role'],
      scope: row.scope === 'write' ? 'write' : 'read',
      policy: parseStoredTokenPolicy(row.policy_json),
      enabled: Boolean(row.enabled),
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      rotatingUntil: rotatingUntil && Date.parse(rotatingUntil) > now ? rotatingUntil : null,
    };
  }

  update(
    userId: string,
    id: string,
    patch: {
      name?: string;
      description?: string;
      enabled?: boolean;
      expiresAt?: string | null;
      policy?: TokenPolicy | null;
      remindDays?: number | null;
    },
    actorId = userId,
  ): { token: ApiTokenSummary; invalidated: boolean } | null {
    const row = this.db.prepare(
      'SELECT t.*, u.role AS user_role FROM api_tokens t JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.user_id=?',
    ).get(id, userId) as Record<string, unknown> | undefined;
    if (!row) return null;

    const prevPolicy = parseStoredTokenPolicy(row.policy_json);
    const prevEnabled = Boolean(row.enabled);
    const prevExpiresAt = row.expires_at ? String(row.expires_at) : null;
    const prevRemindDays = row.remind_days === null || row.remind_days === undefined ? null : Number(row.remind_days);
    const prevScope: ApiTokenScope = row.scope === 'write' ? 'write' : 'read';
    const prevName = String(row.name);
    const prevDesc = typeof row.description === 'string' ? row.description : '';

    const nextName = patch.name !== undefined ? patch.name : prevName;
    const nextDesc = patch.description !== undefined ? patch.description.trim() : prevDesc;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : prevEnabled;
    const nextExpiresAt = patch.expiresAt !== undefined ? patch.expiresAt : prevExpiresAt;
    const nextPolicy = patch.policy !== undefined ? patch.policy : prevPolicy;
    const nextScope: ApiTokenScope = nextPolicy ? 'write' : prevScope;
    const nextRemindDays = patch.remindDays !== undefined ? patch.remindDays : prevRemindDays;

    const policyChanged = patch.policy !== undefined && !policyEquals(prevPolicy, nextPolicy);
    const disabledNow = prevEnabled && !nextEnabled;
    const enabledNow = !prevEnabled && nextEnabled;
    const expiryChanged = patch.expiresAt !== undefined && nextExpiresAt !== prevExpiresAt;
    const remindChanged = patch.remindDays !== undefined && nextRemindDays !== prevRemindDays;

    // Security invariant: disabling a token or changing its policy immediately terminates any rotation grace window.
    const clearRotation = disabledNow || policyChanged;
    const clearReminded = expiryChanged || remindChanged;

    this.db.prepare(
      `UPDATE api_tokens
       SET name=?, description=?, scope=?, policy_json=?, enabled=?, expires_at=?, remind_days=?
           ${clearRotation ? ', previous_token_hash=NULL, rotating_until=NULL' : ''}
           ${clearReminded ? ', reminded_at=NULL' : ''}
       WHERE id=? AND user_id=?`,
    ).run(
      nextName, nextDesc, nextScope, nextPolicy ? JSON.stringify(nextPolicy) : null,
      nextEnabled ? 1 : 0, nextExpiresAt, nextRemindDays, id, userId,
    );

    const changes: string[] = [];
    if (nextName !== prevName) changes.push('name');
    if (nextDesc !== prevDesc) changes.push('description');
    if (expiryChanged) changes.push(nextExpiresAt ? 'expiry updated' : 'expiry cleared');
    if (remindChanged) changes.push(nextRemindDays ? `remind=${nextRemindDays}d` : 'remind cleared');
    if (policyChanged) {
      const desc = describePolicyChange(prevPolicy, nextPolicy);
      if (desc) changes.push(desc);
    }
    if (clearRotation && row.rotating_until) changes.push('grace ended');

    const action: ApiTokenAuditAction = disabledNow ? 'disabled' : enabledNow ? 'enabled' : 'updated';
    this.recordAudit(userId, actorId, id, nextName, String(row.prefix), action, changes.join('; '));

    const updated = this.get(userId, id)!;
    return { token: updated, invalidated: disabledNow || policyChanged };
  }

  rotate(
    userId: string,
    id: string,
    graceSeconds: number,
    actorId = userId,
    now = Date.now(),
  ): { token: ApiTokenSummary; secret: string } | null {
    const row = this.db.prepare(
      'SELECT t.*, u.role AS user_role FROM api_tokens t JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.user_id=?',
    ).get(id, userId) as Record<string, unknown> | undefined;
    if (!row) return null;

    const secret = `${API_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const prefix = secret.slice(0, DISPLAY_LENGTH);
    const oldHash = String(row.token_hash);
    const prevHash = graceSeconds > 0 ? oldHash : null;
    const rotatingUntil = graceSeconds > 0 ? new Date(now + graceSeconds * 1000).toISOString() : null;
    this.db.prepare(
      'UPDATE api_tokens SET token_hash=?, prefix=?, previous_token_hash=?, rotating_until=? WHERE id=? AND user_id=?',
    ).run(digest(secret), prefix, prevHash, rotatingUntil, id, userId);

    this.recordAudit(
      userId, actorId, id, String(row.name), prefix, 'rotated',
      graceSeconds > 0 ? `grace ${graceSeconds}s` : 'immediate',
      new Date(now).toISOString(),
    );
    return { token: this.get(userId, id)!, secret };
  }

  revoke(userId: string, id: string, actorId = userId): boolean {
    const row = this.db.prepare('SELECT name, prefix FROM api_tokens WHERE id=? AND user_id=?').get(id, userId) as { name: string; prefix: string } | undefined;
    if (!row) return false;
    const deleted = Number(this.db.prepare('DELETE FROM api_tokens WHERE id=? AND user_id=?').run(id, userId).changes) > 0;
    if (deleted) this.recordAudit(userId, actorId, id, row.name, row.prefix, 'revoked', '');
    return deleted;
  }

  revokeUser(userId: string): void {
    this.db.prepare('DELETE FROM api_tokens WHERE user_id=?').run(userId);
  }

  /**
   * Resolves a presented token (or its previous secret during an active grace
   * period) to its enabled owner, or null when unknown, disabled, expired or
   * the owner is disabled.
   */
  find(secret: string | undefined, now = Date.now()): ApiTokenOwner | null {
    if (!secret || !TOKEN_PATTERN.test(secret)) return null;
    const hash = digest(secret);
    const nowIso = new Date(now).toISOString();
    const row = this.db.prepare(
      `SELECT t.*, u.username, u.role
       FROM api_tokens t
       JOIN users u ON u.id=t.user_id
       WHERE u.enabled=1 AND t.enabled=1
         AND (t.token_hash=? OR (t.previous_token_hash=? AND t.rotating_until IS NOT NULL AND t.rotating_until > ?))
       LIMIT 1`,
    ).get(hash, hash, nowIso) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (row.expires_at && Date.parse(String(row.expires_at)) <= now) return null;
    const lastUsed = row.last_used_at ? Date.parse(String(row.last_used_at)) : 0;
    if (now - lastUsed >= TOUCH_INTERVAL_MS) {
      this.db.prepare('UPDATE api_tokens SET last_used_at=? WHERE id=?').run(nowIso, String(row.id));
    }
    const rotatingUntil = row.rotating_until ? String(row.rotating_until) : null;
    return {
      tokenId: String(row.id),
      name: String(row.name),
      prefix: String(row.prefix),
      userId: String(row.user_id),
      username: String(row.username),
      role: row.role as UserSummary['role'],
      scope: row.scope === 'write' ? 'write' : 'read',
      policy: parseStoredTokenPolicy(row.policy_json),
      enabled: Boolean(row.enabled),
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      rotatingUntil: rotatingUntil && Date.parse(rotatingUntil) > now ? rotatingUntil : null,
    };
  }

  /** Updates request count, last IP and last used time for an authenticated call. */
  noteCall(tokenId: string, ip: string | null, now = Date.now()): void {
    this.db.prepare(
      'UPDATE api_tokens SET request_count = request_count + 1, last_ip = ?, last_used_at = ? WHERE id = ?',
    ).run(ip ? ip.slice(0, 64) : null, new Date(now).toISOString(), tokenId);
  }

  /**
   * The token a secret belongs to, even when expired, disabled, or past its
   * rotation grace window, so rejected calls still appear in that token's log.
   * Never use this to authenticate.
   */
  identify(secret: string | undefined): { tokenId: string; userId: string; name: string; prefix: string } | null {
    if (!secret || !TOKEN_PATTERN.test(secret)) return null;
    const hash = digest(secret);
    const row = this.db.prepare(
      'SELECT id,user_id,name,prefix FROM api_tokens WHERE token_hash=? OR previous_token_hash=? LIMIT 1',
    ).get(hash, hash);
    return row ? { tokenId: String(row.id), userId: String(row.user_id), name: String(row.name), prefix: String(row.prefix) } : null;
  }

  exists(userId: string, id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM api_tokens WHERE id=? AND user_id=?').get(id, userId);
  }

  listAudit(userId: string, limit = 50): ApiTokenAuditEntry[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db.prepare(
      'SELECT id, at, token_id, token_name, token_prefix, action, summary FROM api_token_audit WHERE user_id=? ORDER BY id DESC LIMIT ?',
    ).all(userId, safeLimit).map(row => ({
      id: Number(row.id),
      at: String(row.at),
      tokenId: String(row.token_id),
      tokenName: String(row.token_name),
      tokenPrefix: String(row.token_prefix),
      action: String(row.action) as ApiTokenAuditAction,
      summary: String(row.summary),
    }));
  }

  dueExpiryReminders(now = Date.now()): DueExpiryReminder[] {
    const nowIso = new Date(now).toISOString();
    const rows = this.db.prepare(
      `SELECT t.id, t.user_id, t.name, t.prefix, t.expires_at, t.remind_days
       FROM api_tokens t
       JOIN users u ON u.id=t.user_id
       WHERE u.enabled=1 AND t.enabled=1
         AND t.expires_at IS NOT NULL AND t.expires_at > ?
         AND t.remind_days IS NOT NULL AND t.reminded_at IS NULL`,
    ).all(nowIso) as Array<Record<string, unknown>>;
    return rows.flatMap(row => {
      const expiresAt = String(row.expires_at);
      const remindDays = Number(row.remind_days);
      const remainingMs = Date.parse(expiresAt) - now;
      if (remainingMs <= remindDays * 86_400_000) {
        return [{ id: String(row.id), userId: String(row.user_id), name: String(row.name), prefix: String(row.prefix), expiresAt, remindDays }];
      }
      return [];
    });
  }

  markExpiryReminded(id: string, at = new Date().toISOString()): void {
    const row = this.db.prepare('SELECT user_id, name, prefix, remind_days FROM api_tokens WHERE id=?').get(id) as { user_id: string; name: string; prefix: string; remind_days: number | null } | undefined;
    if (!row) return;
    this.db.prepare('UPDATE api_tokens SET reminded_at=? WHERE id=?').run(at, id);
    this.recordAudit(row.user_id, 'system', id, row.name, row.prefix, 'expiry_reminded', row.remind_days ? `within ${row.remind_days}d` : '', at);
  }

  purgeExpired(now = Date.now()): number {
    return Number(this.db.prepare('DELETE FROM api_tokens WHERE expires_at IS NOT NULL AND expires_at <= ?').run(new Date(now - EXPIRED_RETENTION_MS).toISOString()).changes);
  }
}
