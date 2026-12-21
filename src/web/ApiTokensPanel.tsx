import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ChevronDown, Copy, KeySquare, Pause, Pencil, Play, RefreshCw, RotateCw, Trash2 } from 'lucide-react';
import {
  ADMIN_ONLY_CAPABILITIES,
  CAPABILITY_GROUPS,
  PRESETS,
  TOKEN_PRESET_IDS,
  effectiveCapabilities,
  isResourceRestricted,
  matchPreset,
  policyDiff,
  type Capability,
  type TokenPolicy,
  type TokenPresetId,
} from '../shared/token-policy';
import type {
  ApiTokenAuditEntry,
  ApiTokenCall,
  ApiTokenCallFilter,
  ApiTokenScope,
  ApiTokenSummary,
  BundlePayload,
  Feed,
  UserSummary,
} from '../shared/types';
import { api } from './api';
import { absoluteTime, copyText, relativeTime } from './format';
import { fmt, t, tKey } from './i18n';

type ScopeChoice = ApiTokenScope | TokenPresetId | 'custom';

const expiryOptions = (): Array<[string, string]> => [['30', t('tokens.days', { count: 30 })], ['90', t('tokens.days', { count: 90 })], ['365', t('tokens.oneYear')], ['', t('tokens.never')]];
const remindOptions = (): Array<[string, string]> => [['', t('tokens.remindOff')], ['7', t('tokens.remindDays', { count: 7 })], ['14', t('tokens.remindDays', { count: 14 })], ['30', t('tokens.remindDays', { count: 30 })]];
const callFilters = (): Array<[ApiTokenCallFilter | '', string]> => [['', t('tokens.filter.all')], ['success', t('tokens.filter.success')], ['denied', t('tokens.filter.denied')], ['error', t('tokens.filter.error')]];
const statusHint = (status: number) => [401, 403, 404, 409, 429].includes(status) ? t(`tokens.status.${status as 401}`) : undefined;

function statusTitle(status: number): string {
  return statusHint(status) ?? (status >= 500 ? t('error.internal') : status >= 400 ? t('tokens.status.rejected') : t('tokens.filter.success'));
}

function emptyPolicy(caps: readonly Capability[] = PRESETS.observer): TokenPolicy {
  return { capabilities: [...caps], feedIds: null, bundleIds: null, workspaceIds: null };
}

function PolicyEditor({
  policy,
  onChange,
  feeds,
  bundles,
  users,
  role,
}: {
  policy: TokenPolicy;
  onChange: (next: TokenPolicy) => void;
  feeds: Feed[];
  bundles: BundlePayload[];
  users: UserSummary[];
  role: 'admin' | 'user';
}) {
  const toggleCap = (cap: Capability) => {
    const has = policy.capabilities.includes(cap);
    const next = has ? policy.capabilities.filter(c => c !== cap) : [...policy.capabilities, cap];
    onChange({ ...policy, capabilities: next });
  };
  const toggleId = (list: string[] | null, id: string): string[] => {
    const base = list ?? [];
    return base.includes(id) ? base.filter(x => x !== id) : [...base, id];
  };
  const effective = effectiveCapabilities(role, 'write', policy);
  const restricted = isResourceRestricted(policy);
  return <div className="token-policy-editor">
    <div className="token-policy-groups">
      {CAPABILITY_GROUPS.filter(group => group.id !== 'settings' || role === 'admin').map(group => <fieldset key={group.id} className="token-cap-group">
        <legend>{tKey(`tokens.group.${group.id}`)}</legend>
        <div className="token-cap-list">
          {group.capabilities.filter(cap => role === 'admin' || !ADMIN_ONLY_CAPABILITIES.has(cap)).map(cap => {
            const checked = policy.capabilities.includes(cap);
            return <label key={cap} className="token-cap-item">
              <input type="checkbox" checked={checked} onChange={() => toggleCap(cap)} />
              <span>{tKey(`tokens.cap.${cap}`)}</span>
            </label>;
          })}
        </div>
      </fieldset>)}
    </div>

    <fieldset className="token-scope-box">
      <legend>{t('tokens.resourceScope')}</legend>
      <div className="token-scope-row">
        <label className="field">
          <span>{t('tokens.group.feeds')}</span>
          <select value={policy.feedIds === null ? 'all' : 'selected'} onChange={e => onChange({ ...policy, feedIds: e.target.value === 'all' ? null : [] })}>
            <option value="all">{t('tokens.scopeFeedsAll')}</option>
            <option value="selected">{t('tokens.scopeFeedsSelected')}</option>
          </select>
        </label>
        <label className="field">
          <span>{t('tokens.group.bundles')}</span>
          <select value={policy.bundleIds === null ? 'all' : 'selected'} onChange={e => onChange({ ...policy, bundleIds: e.target.value === 'all' ? null : [] })}>
            <option value="all">{t('tokens.scopeBundlesAll')}</option>
            <option value="selected">{t('tokens.scopeBundlesSelected')}</option>
          </select>
        </label>
        {role === 'admin' && users.length > 0 && <label className="field">
          <span>{t('tokens.scopeWorkspacesOwn')}</span>
          <select value={policy.workspaceIds === null ? 'own' : 'selected'} onChange={e => onChange({ ...policy, workspaceIds: e.target.value === 'own' ? null : [] })}>
            <option value="own">{t('tokens.scopeWorkspacesOwn')}</option>
            <option value="selected">{t('tokens.scopeWorkspacesSelected')}</option>
          </select>
        </label>}
      </div>
      {policy.feedIds !== null && feeds.length > 0 && <div className="token-resource-list">
        {feeds.map(feed => <label key={feed.id} className="token-cap-item">
          <input type="checkbox" checked={policy.feedIds!.includes(feed.id)} onChange={() => onChange({ ...policy, feedIds: toggleId(policy.feedIds, feed.id) })} />
          <span>{feed.name}</span>
        </label>)}
      </div>}
      {policy.bundleIds !== null && bundles.length > 0 && <div className="token-resource-list">
        {bundles.map(({ bundle }) => <label key={bundle.id} className="token-cap-item">
          <input type="checkbox" checked={policy.bundleIds!.includes(bundle.id)} onChange={() => onChange({ ...policy, bundleIds: toggleId(policy.bundleIds, bundle.id) })} />
          <span>{bundle.name}</span>
        </label>)}
      </div>}
      {role === 'admin' && policy.workspaceIds !== null && users.length > 0 && <div className="token-resource-list">
        {users.map(user => <label key={user.id} className="token-cap-item">
          <input type="checkbox" checked={policy.workspaceIds!.includes(user.id)} onChange={() => onChange({ ...policy, workspaceIds: toggleId(policy.workspaceIds, user.id) })} />
          <span>{user.username}</span>
        </label>)}
      </div>}
    </fieldset>

    <div className="token-policy-preview" role="status">
      <strong>{t('tokens.previewTitle')}</strong>
      <div className="token-preview-tags">
        <span className="badge">{t('tokens.capCount', { count: effective.length })}</span>
        <span className={`badge ${effective.includes('links:read') ? '' : 'good'}`}>{effective.includes('links:read') ? t('tokens.previewLinksYes') : t('tokens.previewLinksNo')}</span>
        {(effective.includes('feeds:delete') || effective.includes('bundles:delete')) && <span className="badge bad">{t('tokens.previewDelete')}</span>}
        {effective.includes('links:rotate') && <span className="badge bad">{t('tokens.previewRotate')}</span>}
      </div>
      {restricted && <p className="hint">{t('tokens.previewRestricted')}</p>}
    </div>
  </div>;
}

/** One token's calls, newest first, with a status filter and cursor paging. */
function TokenCalls({ token, userId }: { token: ApiTokenSummary; userId?: string }) {
  const [filter, setFilter] = useState<ApiTokenCallFilter | ''>('');
  const [calls, setCalls] = useState<ApiTokenCall[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ retentionDays: number; perTokenLimit: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  const load = useCallback(async (next?: string) => {
    const current = generation.current;
    setLoading(true);
    try {
      const page = await api.tokens.calls(token.id, { status: filter || undefined, cursor: next, userId });
      if (current !== generation.current) return;
      setCalls(previous => next ? [...previous, ...page.calls] : page.calls);
      setCursor(page.nextCursor); setMeta({ retentionDays: page.retentionDays, perTokenLimit: page.perTokenLimit }); setError('');
    } catch (e) {
      if (current === generation.current) setError(e instanceof Error ? e.message : t('tokens.callsLoadFailed'));
    } finally { if (current === generation.current) setLoading(false); }
  }, [token.id, filter, userId]);
  useEffect(() => { generation.current++; setCalls([]); setCursor(null); void load(); }, [load, reload]);
  const now = Date.now();
  return <div className="token-calls" role="region" aria-label={t('tokens.callsOf', { name: token.name })}>
    <div className="token-calls-toolbar">
      <div className="detail-actions" role="group" aria-label={t('tokens.filterByStatus')}>{callFilters().map(([value, label]) => <button key={value} type="button" className="button small" aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}</div>
      <button type="button" className="icon-button" aria-label={t('tokens.refreshCalls')} title={t('common.refresh')} disabled={loading} onClick={() => setReload(v => v + 1)}><RefreshCw size={15} className={loading ? 'spin' : undefined} /></button>
    </div>
    {error && <p className="error-note" role="alert">{error}</p>}
    {!error && !loading && !calls.length && <p className="token-calls-empty">{filter ? t('tokens.noMatchingCalls') : t('tokens.noCalls')}</p>}
    {calls.length > 0 && <ol className="token-call-list">{calls.map(call => {
      const failed = call.status >= 400;
      return <li key={call.id} className={`token-call${failed ? ' is-failed' : ''}`} aria-label={`${call.method} ${call.route ?? t('tokens.unmatched')} ${call.status}`}>
        <time dateTime={call.at} title={absoluteTime(call.at)}>{relativeTime(call.at, now)}</time>
        <span className="token-call-request"><span className="token-call-method">{call.method}</span><code className="token-call-route" title={call.route ?? t('tokens.unmatchedTitle')}>{call.route ?? t('tokens.unmatched')}</code></span>
        <span className={`token-call-status ${failed ? 'bad' : 'good'}`} title={statusTitle(call.status)}>{call.status}</span>
        <span className="token-call-duration">{call.durationMs < 1000 ? `${call.durationMs} ms` : `${(call.durationMs / 1000).toFixed(1)} s`}</span>
        <code className="token-call-ip" title={t('tokens.ip')}>{call.ip ?? '—'}</code>
      </li>;
    })}</ol>}
    {cursor && <button type="button" className="button small token-calls-more" disabled={loading} onClick={() => void load(cursor)}>{t('common.loadMore')}</button>}
    {meta && <p className="hint">{t('tokens.callsHint', { days: meta.retentionDays, max: meta.perTokenLimit })}</p>}
  </div>;
}

/**
 * Personal access tokens of the signed-in account. In another account's
 * workspace an administrator sees that account's tokens and calls, read-only.
 */
export function ApiTokensPanel({ notify, target }: { notify: (message: string) => void; target?: UserSummary | null }) {
  const [tokens, setTokens] = useState<ApiTokenSummary[] | null>(null);
  const [audit, setAudit] = useState<ApiTokenAuditEntry[]>([]);
  const [showAudit, setShowAudit] = useState(false);
  const [feeds, setFeeds] = useState<Feed[]>([]);
  const [bundles, setBundles] = useState<BundlePayload[]>([]);
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [role, setRole] = useState<'admin' | 'user'>('user');

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scopeChoice, setScopeChoice] = useState<ScopeChoice>('read');
  const [policy, setPolicy] = useState<TokenPolicy>(() => emptyPolicy(PRESETS.observer));
  const [expiry, setExpiry] = useState('90');
  const [remind, setRemind] = useState('');

  const [created, setCreated] = useState<{ name: string; secret: string; rotated?: boolean } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editExpiry, setEditExpiry] = useState<'keep' | '30' | '90' | '365' | 'never'>('keep');
  const [editRemind, setEditRemind] = useState('');
  const [editPolicy, setEditPolicy] = useState<TokenPolicy | null>(null);

  const [rotating, setRotating] = useState<string | null>(null);
  const [grace, setGrace] = useState<0 | 3600 | 86400>(3600);

  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const readOnly = !!target;

  const load = useCallback(async () => {
    try {
      const [list, auditRes] = await Promise.all([api.tokens.list(target?.id), api.tokens.audit(target?.id)]);
      setTokens(list);
      setAudit(auditRes.items);
    } catch (e) { setError(e instanceof Error ? e.message : t('common.loadFailed')); }
  }, [target?.id]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (readOnly) return;
    void api.auth.status().then(state => {
      const userRole = state.role === 'admin' ? 'admin' : 'user';
      setRole(userRole);
      if (userRole === 'admin') void api.users.list().then(setUsers).catch(() => {});
    }).catch(() => {});
    void api.feeds.list().then(setFeeds).catch(() => {});
    void api.bundles.list().then(setBundles).catch(() => {});
  }, [readOnly]);

  const isFineGrainedChoice = scopeChoice !== 'read' && scopeChoice !== 'write';

  function onScopeChoiceChange(value: ScopeChoice) {
    setScopeChoice(value);
    if (value !== 'read' && value !== 'write' && value !== 'custom') {
      setPolicy(prev => ({ ...prev, capabilities: [...PRESETS[value]] }));
    }
  }

  function onCreatePolicyChange(next: TokenPolicy) {
    setPolicy(next);
    setScopeChoice(matchPreset(next.capabilities));
  }

  async function create(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const result = await api.tokens.create({
        name: name.trim(),
        scope: scopeChoice === 'read' ? 'read' : 'write',
        expiresInDays: expiry ? Number(expiry) : null,
        description: description.trim(),
        remindDays: remind ? Number(remind) : null,
        ...(isFineGrainedChoice ? { policy } : {}),
      });
      setCreated({ name: result.token.name, secret: result.secret });
      setName(''); setDescription('');
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : t('common.createFailed')); } finally { setBusy(false); }
  }

  function startEdit(token: ApiTokenSummary) {
    setEditing(token.id);
    setRotating(null);
    setEditName(token.name);
    setEditDesc(token.description ?? '');
    setEditExpiry('keep');
    setEditRemind(token.remindDays ? String(token.remindDays) : '');
    setEditPolicy(token.policy ? { ...token.policy, capabilities: [...token.policy.capabilities], feedIds: token.policy.feedIds ? [...token.policy.feedIds] : null, bundleIds: token.policy.bundleIds ? [...token.policy.bundleIds] : null, workspaceIds: token.policy.workspaceIds ? [...token.policy.workspaceIds] : null } : null);
  }

  async function saveEdit(token: ApiTokenSummary) {
    setBusy(true); setError('');
    try {
      await api.tokens.update(token.id, {
        name: editName.trim(),
        description: editDesc.trim(),
        remindDays: editRemind ? Number(editRemind) : null,
        ...(editExpiry === 'keep' ? {} : { expiresInDays: editExpiry === 'never' ? null : Number(editExpiry) }),
        ...(editPolicy !== null ? { policy: editPolicy } : {}),
      });
      setEditing(null);
      notify(t('tokens.updated'));
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : t('common.saveFailed')); } finally { setBusy(false); }
  }

  async function toggleEnabled(token: ApiTokenSummary) {
    setError('');
    try {
      const next = token.enabled === false;
      await api.tokens.update(token.id, { enabled: next });
      notify(next ? t('tokens.resumedMsg') : t('tokens.pausedMsg'));
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : t('common.saveFailed')); }
  }

  async function confirmRotate(token: ApiTokenSummary) {
    setBusy(true); setError('');
    try {
      const result = await api.tokens.rotate(token.id, grace);
      setCreated({ name: result.token.name, secret: result.secret, rotated: true });
      setRotating(null);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : t('common.saveFailed')); } finally { setBusy(false); }
  }

  async function revoke(token: ApiTokenSummary) {
    if (!confirm(t('tokens.confirmRevoke', { name: token.name }))) return;
    setError('');
    try { await api.tokens.revoke(token.id); notify(t('tokens.revoked')); await load(); } catch (e) { setError(e instanceof Error ? e.message : t('tokens.revokeFailed')); }
  }

  const editingToken = useMemo(() => tokens?.find(tok => tok.id === editing) ?? null, [tokens, editing]);
  const migrationPreview = editingToken && !editingToken.policy && editPolicy ? policyDiff(role, editingToken.scope, null, editPolicy) : null;

  const now = Date.now();
  return <section className="panel settings-form api-tokens" aria-label={t('tokens.title')}>
    <div className="panel-heading"><h2>{t('tokens.title')}</h2><KeySquare size={19} /></div>
    {readOnly
      ? <p className="muted">{t('tokens.readOnly', { name: target.username })}</p>
      : <p className="muted">{t('tokens.leadBefore')}<code>{t('tokens.leadHeader')}</code>{t('tokens.leadAfter')}</p>}
    {!readOnly && <form className="api-token-create" onSubmit={create} aria-label={t('tokens.create')}>
      <div className="api-token-form">
        <label className="field"><span>{t('label.tokenName')}</span><input required maxLength={100} value={name} onChange={e => setName(e.target.value)} placeholder={t('tokens.namePlaceholder')} /></label>
        <label className="field"><span>{t('tokens.scope')}</span><select value={scopeChoice} onChange={e => onScopeChoiceChange(e.target.value as ScopeChoice)}>
          <option value="read">{t('tokens.scopeRead')}</option>
          <option value="write">{t('tokens.scopeWrite')}</option>
          {TOKEN_PRESET_IDS.map(id => <option key={id} value={id}>{tKey(`tokens.preset.${id}`)}</option>)}
          <option value="custom">{t('tokens.preset.custom')}</option>
        </select></label>
        <label className="field"><span>{t('tokens.expiry')}</span><select value={expiry} onChange={e => setExpiry(e.target.value)}>{expiryOptions().map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <button className="button primary" disabled={busy || !name.trim()}>{t('tokens.createButton')}</button>
      </div>
      {isFineGrainedChoice && <div className="api-token-extras">
        <div className="api-token-meta-row">
          <label className="field"><span>{t('tokens.description')}</span><input maxLength={200} value={description} onChange={e => setDescription(e.target.value)} placeholder={t('tokens.descriptionPlaceholder')} /></label>
          <label className="field"><span>{t('tokens.remind')}</span><select value={remind} onChange={e => setRemind(e.target.value)}>{remindOptions().map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        </div>
        <PolicyEditor policy={policy} onChange={onCreatePolicyChange} feeds={feeds} bundles={bundles} users={users} role={role} />
      </div>}
    </form>}
    {created && <div className="api-token-created" role="status">
      <strong>{created.rotated ? t('tokens.rotatedNamed', { name: created.name }) : t('tokens.createdNamed', { name: created.name })}</strong>
      <div className="copy-row"><input readOnly aria-label={t('tokens.newToken')} value={created.secret} onFocus={e => e.target.select()} spellCheck={false} /><button type="button" className="button primary" onClick={() => void copyText(created.secret).then(() => notify(t('tokens.copied'))).catch(() => setError(t('tokens.copyFailed')))}><Copy size={15} />{t('common.copy')}</button></div>
      <button type="button" className="button small" onClick={() => setCreated(null)}>{t('tokens.saved')}</button>
    </div>}
    {error && <p className="error-note" role="alert">{error}</p>}
    {tokens === null ? <p className="muted">{t('tokens.loading')}</p> : tokens.length ? <ul className="api-token-list">{tokens.map(token => {
      const expired = !!token.expiresAt && Date.parse(token.expiresAt) <= now;
      const disabled = token.enabled === false;
      const rotatingNow = !!token.rotatingUntil && Date.parse(token.rotatingUntil) > now;
      const usage = token.usage24h;
      const expanded = open === token.id;
      const isEditing = editing === token.id;
      const isRotating = rotating === token.id;
      return <li key={token.id} className={`api-token-row${expanded ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}`} aria-label={t('tokens.named', { name: token.name })}>
        <div className="api-token-summary">
          <div className="api-token-main">
            <strong>{token.name}</strong>
            <span className="inline">
              <code>{token.prefix}…</code>
              {token.policy
                ? <span className="badge good">{t('tokens.policyBadge')} · {t('tokens.capCount', { count: token.effectiveCapabilities?.length ?? token.policy.capabilities.length })}</span>
                : <span className={`badge ${token.scope === 'write' ? '' : 'good'}`}>{token.scope === 'write' ? t('tokens.write') : t('tokens.read')}</span>}
              {disabled && <span className="badge bad">{t('tokens.disabled')}</span>}
              {rotatingNow && <span className="badge">{t('tokens.rotating')}</span>}
              {expired && <span className="badge bad">{t('tokens.expired')}</span>}
            </span>
            {token.description && <small className="token-desc">{token.description}</small>}
            <small>
              {t('tokens.createdLabel')} <span title={absoluteTime(token.createdAt)}>{relativeTime(token.createdAt, now)}</span>
              {' · '}
              {token.expiresAt ? <>{expired ? t('tokens.expiredOn') : t('tokens.validUntil')} <span title={absoluteTime(token.expiresAt)}>{fmt.date(token.expiresAt, { dateStyle: 'medium' })}</span></> : t('tokens.never')}
              {' · '}
              {token.lastUsedAt ? <>{t('tokens.lastUsed')} <span title={absoluteTime(token.lastUsedAt)}>{relativeTime(token.lastUsedAt, now)}</span></> : t('tokens.unused')}
              {token.lastIp ? <> · <code>{token.lastIp}</code></> : null}
              {typeof token.requestCount === 'number' && token.requestCount > 0 ? <> · {t('tokens.requestsTotal', { count: token.requestCount })}</> : null}
            </small>
          </div>
          <div className="api-token-actions">
            {usage && <span className="api-token-usage" title={t('tokens.last24hTitle')}>{t('tokens.last24h', { count: usage.calls })}{usage.failures > 0 && <em>{t('tokens.failures', { count: usage.failures })}</em>}</span>}
            {!readOnly && <>
              <button type="button" className="button small" aria-label={`${t('tokens.edit')} ${token.name}`} onClick={() => isEditing ? setEditing(null) : startEdit(token)}><Pencil size={13} />{t('tokens.edit')}</button>
              <button type="button" className="button small" aria-label={`${disabled ? t('tokens.resume') : t('tokens.pause')} ${token.name}`} onClick={() => void toggleEnabled(token)}>{disabled ? <Play size={13} /> : <Pause size={13} />}{disabled ? t('tokens.resume') : t('tokens.pause')}</button>
              <button type="button" className="button small" aria-label={`${t('tokens.rotate')} ${token.name}`} onClick={() => { setRotating(isRotating ? null : token.id); setEditing(null); }}><RotateCw size={13} />{t('tokens.rotate')}</button>
            </>}
            <button type="button" className="button small" aria-expanded={expanded} aria-label={t('tokens.callsOf', { name: token.name })} onClick={() => setOpen(expanded ? null : token.id)}>{t('tokens.calls')}<ChevronDown size={14} className="chevron" /></button>
            {!readOnly && <button type="button" className="button small danger" aria-label={t('tokens.revokeOf', { name: token.name })} onClick={() => void revoke(token)}><Trash2 size={14} />{t('tokens.revoke')}</button>}
          </div>
        </div>
        {isRotating && <div className="token-inline-panel">
          <label className="field"><span>{t('tokens.rotateGrace')}</span><select value={String(grace)} onChange={e => setGrace(Number(e.target.value) as 0 | 3600 | 86400)}>
            <option value="0">{t('tokens.grace0')}</option>
            <option value="3600">{t('tokens.grace3600')}</option>
            <option value="86400">{t('tokens.grace86400')}</option>
          </select></label>
          <div className="detail-actions">
            <button type="button" className="button primary small" disabled={busy} onClick={() => void confirmRotate(token)}>{t('tokens.rotateConfirm')}</button>
            <button type="button" className="button small" onClick={() => setRotating(null)}>{t('tokens.cancel')}</button>
          </div>
        </div>}
        {isEditing && <div className="token-inline-panel token-edit-panel">
          <div className="api-token-meta-row">
            <label className="field"><span>{t('label.tokenName')}</span><input maxLength={100} value={editName} onChange={e => setEditName(e.target.value)} /></label>
            <label className="field"><span>{t('tokens.description')}</span><input maxLength={200} value={editDesc} onChange={e => setEditDesc(e.target.value)} /></label>
            <label className="field"><span>{t('tokens.expiry')}</span><select value={editExpiry} onChange={e => setEditExpiry(e.target.value as typeof editExpiry)}>
              <option value="keep">{t('tokens.keepExpiry')}</option>
              <option value="30">{t('tokens.extend30')}</option>
              <option value="90">{t('tokens.extend90')}</option>
              <option value="365">{t('tokens.extend365')}</option>
              <option value="never">{t('tokens.clearExpiry')}</option>
            </select></label>
            <label className="field"><span>{t('tokens.remind')}</span><select value={editRemind} onChange={e => setEditRemind(e.target.value)}>{remindOptions().map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          </div>
          {editPolicy
            ? <>
              {migrationPreview && <p className="hint">{t('tokens.migrationDiff', { added: migrationPreview.added.length, removed: migrationPreview.removed.length })}</p>}
              <PolicyEditor policy={editPolicy} onChange={setEditPolicy} feeds={feeds} bundles={bundles} users={users} role={role} />
            </>
            : <button type="button" className="button small" onClick={() => setEditPolicy(emptyPolicy(token.scope === 'read' ? PRESETS.observer : PRESETS.full))}>{t('tokens.policyBadge')}</button>}
          <div className="detail-actions">
            <button type="button" className="button primary small" disabled={busy || !editName.trim()} onClick={() => void saveEdit(token)}>{t('tokens.save')}</button>
            <button type="button" className="button small" onClick={() => setEditing(null)}>{t('tokens.cancel')}</button>
          </div>
        </div>}
        {expanded && <TokenCalls token={token} userId={target?.id} />}
      </li>;
    })}</ul> : <p className="muted">{readOnly ? t('tokens.noneForAccount') : t('tokens.none')}</p>}

    <div className="token-audit-section">
      <button type="button" className="button small" aria-expanded={showAudit} onClick={() => setShowAudit(v => !v)}>{t('tokens.auditTitle')} ({audit.length})<ChevronDown size={14} className="chevron" /></button>
      {showAudit && (audit.length ? <ol className="token-call-list token-audit-list">{audit.map(item => <li key={item.id} className="token-call">
        <time dateTime={item.at} title={absoluteTime(item.at)}>{relativeTime(item.at, now)}</time>
        <span className="token-call-request"><span className="token-call-method">{tKey(`tokens.audit.${item.action}`)}</span><span>{item.tokenName} <code>{item.tokenPrefix}…</code></span></span>
        <span className="muted">{item.summary || '—'}</span>
      </li>)}</ol> : <p className="token-calls-empty">{t('tokens.auditEmpty')}</p>)}
    </div>
    <p className="hint">{t('tokens.docs')}<a className="text-link" href="/api/openapi.json" target="_blank" rel="noreferrer">/api/openapi.json</a></p>
  </section>;
}
