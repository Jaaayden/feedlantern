/**
 * Fine-grained personal access token policy shared by the server, web UI, CLI
 * and MCP server. Legacy tokens keep `policy: null` and use their coarse
 * `scope: 'read' | 'write'` contract unchanged.
 */

export const CAPABILITIES = [
  'feeds:read',
  'feeds:write',
  'feeds:delete',
  'feeds:refresh',
  'feeds:bulk',
  'feeds:logs',
  'bundles:read',
  'bundles:write',
  'bundles:delete',
  'links:read',
  'links:rotate',
  'preview:run',
  'browser:run',
  'credentials:read',
  'credentials:write',
  'network:read',
  'network:write',
  'notifications:read',
  'notifications:write',
  'notifications:test',
  'settings:read',
  'settings:write',
  'jobs:read',
  'jobs:write',
  'statistics:read',
  'translations:run',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

const CAPABILITY_SET = new Set<string>(CAPABILITIES);

export const isCapability = (value: unknown): value is Capability =>
  typeof value === 'string' && CAPABILITY_SET.has(value);

/** Capabilities reserved for administrator accounts. */
export const ADMIN_ONLY_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'settings:read',
  'settings:write',
]);

/** Read-only capabilities granted to legacy `scope: 'read'` tokens (with `settings:read` for admins only). */
export const READ_ONLY_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'feeds:read',
  'feeds:logs',
  'bundles:read',
  'links:read',
  'credentials:read',
  'network:read',
  'notifications:read',
  'settings:read',
  'jobs:read',
  'statistics:read',
]);

/** Global / workspace-wide capabilities that cannot be used by a feed- or bundle-restricted token. */
export const GLOBAL_ONLY_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'credentials:read',
  'credentials:write',
  'network:read',
  'network:write',
  'notifications:read',
  'notifications:write',
  'notifications:test',
  'settings:read',
  'settings:write',
  'statistics:read',
]);

export interface CapabilityGroup {
  id: 'feeds' | 'bundles' | 'links' | 'tools' | 'credentials' | 'network' | 'notifications' | 'jobs' | 'settings';
  capabilities: readonly Capability[];
}

export const CAPABILITY_GROUPS: readonly CapabilityGroup[] = [
  { id: 'feeds', capabilities: ['feeds:read', 'feeds:write', 'feeds:delete', 'feeds:refresh', 'feeds:bulk', 'feeds:logs', 'translations:run', 'statistics:read'] },
  { id: 'bundles', capabilities: ['bundles:read', 'bundles:write', 'bundles:delete'] },
  { id: 'links', capabilities: ['links:read', 'links:rotate'] },
  { id: 'tools', capabilities: ['preview:run', 'browser:run'] },
  { id: 'jobs', capabilities: ['jobs:read', 'jobs:write'] },
  { id: 'credentials', capabilities: ['credentials:read', 'credentials:write'] },
  { id: 'network', capabilities: ['network:read', 'network:write'] },
  { id: 'notifications', capabilities: ['notifications:read', 'notifications:write', 'notifications:test'] },
  { id: 'settings', capabilities: ['settings:read', 'settings:write'] },
];

export const PRESETS = {
  observer: [
    'feeds:read',
    'feeds:logs',
    'bundles:read',
    'statistics:read',
    'jobs:read',
    'credentials:read',
    'network:read',
    'notifications:read',
  ] as readonly Capability[],
  refresh: [
    'feeds:read',
    'feeds:refresh',
    'feeds:logs',
  ] as readonly Capability[],
  editor: [
    'feeds:read',
    'feeds:write',
    'feeds:refresh',
    'feeds:logs',
    'bundles:read',
    'bundles:write',
    'preview:run',
    'browser:run',
    'jobs:read',
    'jobs:write',
    'statistics:read',
    'translations:run',
  ] as readonly Capability[],
  automation: [
    'feeds:read',
    'feeds:write',
    'feeds:refresh',
    'feeds:bulk',
    'feeds:logs',
    'bundles:read',
    'bundles:write',
    'links:read',
    'preview:run',
    'browser:run',
    'credentials:read',
    'network:read',
    'notifications:read',
    'jobs:read',
    'jobs:write',
    'statistics:read',
    'translations:run',
  ] as readonly Capability[],
  full: [...CAPABILITIES] as readonly Capability[],
} as const satisfies Record<string, readonly Capability[]>;

export type TokenPresetId = keyof typeof PRESETS;
export const TOKEN_PRESET_IDS: readonly TokenPresetId[] = ['observer', 'refresh', 'editor', 'automation', 'full'];

/**
 * Resource restrictions of a fine-grained access token.
 * - `null`: all resources of that kind (for `workspaceIds`, `null` still means
 *   the token owner's own workspace only; cross-workspace admin access requires
 *   explicitly listing workspace IDs).
 * - `[]`: no resources of that kind.
 */
export interface TokenPolicy {
  capabilities: Capability[];
  feedIds: string[] | null;
  bundleIds: string[] | null;
  workspaceIds: string[] | null;
}

export const TOKEN_POLICY_MAX_IDS = 500;

export class TokenPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenPolicyError';
  }
}

function normalizeIdList(value: unknown, field: string): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > TOKEN_POLICY_MAX_IDS) {
    throw new TokenPolicyError(`${field} must be an array of at most ${TOKEN_POLICY_MAX_IDS} IDs or null`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw new TokenPolicyError(`${field} entries must be strings`);
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 200) throw new TokenPolicyError(`${field} entries must be 1–200 characters`);
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

/** Validates and canonicalizes an incoming `TokenPolicy` payload. */
export function normalizeTokenPolicy(raw: unknown): TokenPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TokenPolicyError('policy must be an object');
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!['capabilities', 'feedIds', 'bundleIds', 'workspaceIds'].includes(key)) {
      throw new TokenPolicyError(`unknown policy field: ${key}`);
    }
  }
  if (!Array.isArray(body.capabilities)) {
    throw new TokenPolicyError('policy.capabilities must be an array');
  }
  const selected = new Set<Capability>();
  for (const entry of body.capabilities) {
    if (!isCapability(entry)) throw new TokenPolicyError(`unknown capability: ${String(entry)}`);
    selected.add(entry);
  }
  return {
    capabilities: CAPABILITIES.filter(cap => selected.has(cap)),
    feedIds: normalizeIdList(body.feedIds, 'feedIds'),
    bundleIds: normalizeIdList(body.bundleIds, 'bundleIds'),
    workspaceIds: normalizeIdList(body.workspaceIds, 'workspaceIds'),
  };
}

/** Safe parser for rows already stored in SQLite; returns null only for null/undefined. */
export function parseStoredTokenPolicy(raw: unknown): TokenPolicy | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') return { capabilities: [], feedIds: [], bundleIds: [], workspaceIds: [] };
  try {
    return normalizeTokenPolicy(JSON.parse(raw));
  } catch {
    // Fail closed if a stored policy row is corrupted.
    return { capabilities: [], feedIds: [], bundleIds: [], workspaceIds: [] };
  }
}

export function isResourceRestricted(policy: TokenPolicy | null | undefined): boolean {
  return !!policy && (policy.feedIds !== null || policy.bundleIds !== null);
}

/** Computes the capabilities actually usable by this token, intersected with its owner's role and scope restrictions. */
export function effectiveCapabilities(
  role: 'admin' | 'user',
  scope: 'read' | 'write',
  policy: TokenPolicy | null,
): Capability[] {
  if (policy === null) {
    return CAPABILITIES.filter(cap => {
      if (role !== 'admin' && ADMIN_ONLY_CAPABILITIES.has(cap)) return false;
      if (scope === 'read') return READ_ONLY_CAPABILITIES.has(cap);
      return true;
    });
  }
  const allowed = new Set<Capability>(policy.capabilities);
  const restricted = isResourceRestricted(policy);
  return CAPABILITIES.filter(cap => {
    if (!allowed.has(cap)) return false;
    if (role !== 'admin' && ADMIN_ONLY_CAPABILITIES.has(cap)) return false;
    if (restricted && GLOBAL_ONLY_CAPABILITIES.has(cap)) return false;
    return true;
  });
}

export function policyEquals(a: TokenPolicy | null | undefined, b: TokenPolicy | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Compares a token's current permissions against a candidate policy (used for legacy migration previews). */
export function policyDiff(
  role: 'admin' | 'user',
  oldScope: 'read' | 'write',
  oldPolicy: TokenPolicy | null,
  nextPolicy: TokenPolicy | null,
): { added: Capability[]; removed: Capability[]; scopeChanged: boolean } {
  const before = new Set(effectiveCapabilities(role, oldScope, oldPolicy));
  const afterCaps = effectiveCapabilities(role, nextPolicy ? 'write' : oldScope, nextPolicy);
  const after = new Set(afterCaps);
  const added = CAPABILITIES.filter(cap => after.has(cap) && !before.has(cap));
  const removed = CAPABILITIES.filter(cap => before.has(cap) && !after.has(cap));
  const scopeChanged = JSON.stringify([oldPolicy?.feedIds ?? null, oldPolicy?.bundleIds ?? null, oldPolicy?.workspaceIds ?? null])
    !== JSON.stringify([nextPolicy?.feedIds ?? null, nextPolicy?.bundleIds ?? null, nextPolicy?.workspaceIds ?? null]);
  return { added, removed, scopeChanged };
}

/** Checks whether a matching preset ID represents the given capabilities list. */
export function matchPreset(capabilities: readonly Capability[]): TokenPresetId | 'custom' {
  const key = [...new Set(capabilities)].sort().join(',');
  for (const id of TOKEN_PRESET_IDS) {
    if ([...PRESETS[id]].sort().join(',') === key) return id;
  }
  return 'custom';
}
