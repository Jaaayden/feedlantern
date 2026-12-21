import type { SourceResult } from './rss-source.js';
import { siteKey } from './task-pool.js';
import { randomUUID } from 'node:crypto';
import type { DetectionResult, Feed, FeedInput, ImportEntry, ImportJob, TranslationMode } from '../shared/types.js';

/** Jobs saved before 0.7 call the translation-only mode `chinese`. */
const translationMode = (entry: Pick<ImportEntry, 'translationMode'>): TranslationMode => (entry.translationMode as string) === 'chinese' ? 'translated' : entry.translationMode ?? 'bilingual';
import type { Store } from './store.js';
import { AppError } from './auth.js';
import { LocalizedError, msg, tl, withLocale } from './i18n.js';

export function normalizeSource(value: string): string {
  const url = new URL(value.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new LocalizedError(msg('error.sourceUrlInvalid'));
  url.hash = '';
  return url.href;
}

export class ImportJobs {
  private running = false;
  private stopped = false;
  private claimed = new Set<string>();
  private restartRequested = false;
  constructor(private store: Store, private enqueue: <T>(fn: () => Promise<T>, keys?: string[]) => Promise<T>,
    private discover: (entry: ImportEntry, signal?: AbortSignal) => Promise<{ title: string; detection: DetectionResult }>,
    private scrape: (input: FeedInput, signal?: AbortSignal) => Promise<import('../shared/types.js').ExtractedItem[]>,
    private describeError: (error: unknown) => string = () => tl('error.detectFailed'),
    private concurrency = 1,
    private loadRss?: (entry: ImportEntry, signal?: AbortSignal) => Promise<SourceResult>, private wakeTranslation?: () => void,
    private tokenCheck?: (tokenId: string, ownerId: string) => boolean,
    private tokenSignal?: (tokenId: string) => AbortSignal) {}

  recover() {
    this.stopped = false;
    this.restartRequested = this.running;
    for (const job of this.store.listImportJobs()) {
      for (const entry of job.entries) if (entry.state === 'running') entry.state = 'queued';
      this.store.saveImportJob(job);
    }
    this.wake();
  }
  stop() { this.stopped = true; }
  setConcurrency(value: number) { this.concurrency = value; }
  create(entries: Array<Pick<ImportEntry, 'url' | 'credentialId' | 'networkProfileId' | 'intervalMinutes' | 'sourceType' | 'translationMode' | 'targetLanguage' | 'translationProvider'>>, ownerId = 'admin', actorId = ownerId, tokenId?: string): ImportJob {
    if (this.store.listImportJobs().filter(j => j.entries.some(e => ['queued', 'running'].includes(e.state))).length >= 10) throw new AppError(429, 'error.importBusy');
    const job: ImportJob = { actorId, ownerId, ...(tokenId ? { tokenId } : {}), id: randomUUID(), createdAt: new Date().toISOString(), entries: [] };
    const seen = new Set<string>();
    for (const input of entries) {
      const url = normalizeSource(input.url);
      if (seen.has(url)) continue;
      seen.add(url);
      const existing = this.existing(url, input, ownerId);
      job.entries.push({ ...input, url, id: randomUUID(), state: existing ? 'existing' : 'queued', feedId: existing?.id });
    }
    this.store.saveImportJob(job); this.wake(); return job;
  }
  get(id: string) {
    const job = this.store.listImportJobs().find(j => j.id === id);
    if (!job) throw new AppError(404, 'error.importJobNotFound');
    return job;
  }
  update(id: string, action: 'cancel' | 'retry', entryId?: string, actorId?: string, tokenId?: string) {
    const job = this.get(id);
    if (action === 'retry') {
      if (actorId) job.actorId = actorId;
      if (tokenId !== undefined) job.tokenId = tokenId;
      else delete job.tokenId;
    }
    for (const entry of job.entries) {
      if (entryId && entry.id !== entryId) continue;
      if (action === 'cancel' && entry.state === 'queued') entry.state = 'canceled';
      if (action === 'retry' && ['failed', 'canceled'].includes(entry.state)) { entry.state = 'queued'; delete entry.error; }
    }
    this.store.saveImportJob(job); this.wake(); return job;
  }
  async confirm(id: string, entryId: string, input: FeedInput, authorize?: () => unknown, actorId?: string) {
    return this.enqueue(async () => {
      authorize?.();
      const job = this.get(id);
      if (actorId) job.actorId = actorId;
      if (!this.authorized(job)) throw new AppError(401, 'error.accountDisabled');
      const generation = this.store.userGeneration(job.ownerId);
      const actionSignal = this.signal(job);
      if (input.credentialId && !this.store.owns('credentials', input.credentialId, job.ownerId ?? 'admin')) throw new AppError(404, 'error.credentialNotFound');
      if (input.networkProfileId && !this.store.owns('network_profiles', input.networkProfileId, job.ownerId ?? 'admin')) throw new AppError(404, 'error.networkProfileNotFound');
      const entry = job.entries.find(e => e.id === entryId);
      if (!entry) throw new AppError(404, 'error.importEntryNotFound');
      if (entry.sourceType === 'rss') throw new AppError(400, 'error.importRssRetry');
      if (entry.feedId) return this.store.getFeed(entry.feedId);
      if (!['review', 'failed'].includes(entry.state)) throw new AppError(409, 'error.importEntryNotReady');
      if (normalizeSource(input.url) !== entry.url) throw new AppError(400, 'error.importUrlChanged');
      const existing = this.existing(entry.url, entry, job.ownerId);
      if (existing) { entry.state = 'existing'; entry.feedId = existing.id; this.store.saveImportJob(job); return existing; }
      const startedAt = new Date().toISOString(), started = performance.now();
      const items = await this.scrape(input, this.signal(job));
      authorize?.();
      if (actionSignal.aborted || !this.authorized(job) || generation !== this.store.userGeneration(job.ownerId)) throw new AppError(401, 'error.accountDisabled');
      if (!items.length) throw new AppError(400, 'error.noItemsMatched');
      return this.complete(job, entry, input, items, startedAt, performance.now() - started);
    }, [siteKey(input.url)]);
  }
  private existing(url: string, entry: Pick<ImportEntry, 'sourceType' | 'translationMode' | 'targetLanguage'>, ownerId = 'admin'): Feed | undefined { return this.store.listFeeds(ownerId).find(f => normalizeSource(f.url) === url && (f.sourceType ?? 'website') === (entry.sourceType ?? 'website') && (entry.sourceType !== 'rss' || (f.translationMode ?? 'bilingual') === translationMode(entry) && (translationMode(entry) === 'original' || (f.targetLanguage ?? 'zh-CN') === (entry.targetLanguage ?? 'zh-CN')))); }
  private complete(job: ImportJob, entry: ImportEntry, input: FeedInput, items: import('../shared/types.js').ExtractedItem[], startedAt: string, durationMs: number, rss?: SourceResult) {
    return this.store.transaction(() => {
      const existing = this.existing(entry.url, entry, job.ownerId);
      if (existing) {
        entry.state = 'existing'; entry.feedId = existing.id;
        const current = this.get(job.id);
        current.entries = current.entries.map(e => e.id === entry.id ? entry : e);
        this.store.saveImportJob(current);
        return existing;
      }
      const { feed } = this.store.createFeed(input, job.ownerId);
      const runId = this.store.history.start(feed.id, 'import', startedAt);
      const counts = { itemCount: 0, newItemCount: 0 };
      if (rss) {
        Object.assign(counts, this.store.translations.upsert(feed, this.store.translations.incoming(feed.id, rss.items)));
        this.store.translations.saveSource(feed.id, rss);
      } else this.store.upsertItems(feed, items, counts);
      if (!rss && !counts.itemCount) throw new AppError(400, 'error.noItemsMatched');
      this.store.markFetchStart(feed.id, feed.nextFetchAt);
      this.store.markFetchSuccess(feed.id, feed.nextFetchAt);
      this.store.history.succeed(runId, feed.id, durationMs, counts);
      entry.state = 'created'; entry.feedId = feed.id; delete entry.detection; delete entry.error;
      // Reload so cancel/retry changes made during network I/O aren't lost.
      const current = this.get(job.id);
      current.entries = current.entries.map(e => e.id === entry.id ? entry : e);
      this.store.saveImportJob(current);
      return this.store.getFeed(feed.id)!;
    });
  }
  private authorized(job: ImportJob): boolean {
    const ownerId = job.ownerId ?? 'admin', actorId = job.actorId ?? ownerId;
    if (!(this.store.isUserActive(ownerId) && this.store.isUserActive(actorId) && (ownerId === actorId || this.store.getUser(actorId)?.role === 'admin'))) return false;
    if (job.tokenId && this.tokenCheck && !this.tokenCheck(job.tokenId, ownerId)) return false;
    return true;
  }
  private signal(job: ImportJob): AbortSignal {
    const signals = [this.store.userSignal(job.ownerId), this.store.userSignal(job.actorId ?? job.ownerId)];
    if (job.tokenId && this.tokenSignal) signals.push(this.tokenSignal(job.tokenId));
    return AbortSignal.any(signals);
  }
  private requeue(id: string, entryId: string) {
    const job = this.store.listImportJobs().find(j => j.id === id);
    if (!job) return;
    for (const entry of job.entries) if (entry.id === entryId && entry.state === 'running') entry.state = 'queued';
    this.store.saveImportJob(job);
  }
  wake() { if (this.running && !this.stopped) this.restartRequested = true; if (!this.running && !this.stopped) void this.run().catch(() => { /* persisted running entries recover on restart */ }); }
  private async run() {
    this.running = true;
    try {
      await Promise.allSettled(Array.from({ length: this.concurrency }, () => this.worker()));
    } finally {
      this.running = false;
      if (this.restartRequested) { this.restartRequested = false; this.wake(); }
    }
  }
  private async worker() {
      while (!this.stopped) {
        const job = this.store.listImportJobs().reverse().find(j => this.authorized(j) && j.entries.some(e => e.state === 'queued' && !this.claimed.has(e.id)));
        const pending = job?.entries.find(e => e.state === 'queued' && !this.claimed.has(e.id));
        if (!job || !pending) break;
        this.claimed.add(pending.id);
        // Results and errors are stored in the language of the job's owner.
        try { await this.enqueue(() => withLocale(() => this.store.ownerLocale(job.ownerId), async () => {
          if (this.stopped || !this.authorized(job)) return;
          const generation = this.store.userGeneration(job.ownerId);
          const signal = this.signal(job);
          const stillActive = () => !signal.aborted && this.authorized(job) && generation === this.store.userGeneration(job.ownerId);
          const current = this.get(job.id), entry = current.entries.find(e => e.id === pending.id)!;
          if (entry.state !== 'queued') return;
          const existing = this.existing(entry.url, entry, job.ownerId);
          if (existing) { entry.state = 'existing'; entry.feedId = existing.id; this.store.saveImportJob(current); return; }
          entry.state = 'running'; this.store.saveImportJob(current);
          try {
            const startedAt = new Date().toISOString(), started = performance.now();
            if (entry.sourceType === 'rss') {
              if (!this.loadRss) throw new AppError(501, 'error.rssImportUnavailable');
              const rss = await this.loadRss(entry, this.signal(job));
              if (!stillActive()) { this.requeue(job.id, entry.id); return; }
              entry.title = rss.title;
              this.complete(current, entry, { sourceType: 'rss', translationMode: translationMode(entry), targetLanguage: entry.targetLanguage ?? 'zh-CN', translationProvider: translationMode(entry) === 'original' ? null : entry.translationProvider ?? null, name: (rss.title.trim() || new URL(entry.url).host).slice(0, 200), url: entry.url, credentialId: null, networkProfileId: entry.networkProfileId ?? null, intervalMinutes: entry.intervalMinutes, waitMs: 0, rules: { item: '', title: '', link: '' } }, [], startedAt, performance.now() - started, rss);
              if (translationMode(entry) !== 'original') this.wakeTranslation?.();
              return;
            }
            const { title, detection } = await this.discover(entry, this.signal(job));
            if (!stillActive()) { this.requeue(job.id, entry.id); return; }
            entry.title = title;
            const candidate = detection.candidates.find(c => c.id === detection.recommendedId && c.confidence === 'high');
            if (candidate && candidate.items.length >= 3) {
              this.complete(current, entry, { name: (title.trim() || new URL(entry.url).host).slice(0, 200), url: entry.url, credentialId: entry.credentialId, networkProfileId: entry.networkProfileId ?? null, intervalMinutes: entry.intervalMinutes, waitMs: 1000, rules: candidate.rules, ruleOrigins: Object.fromEntries(Object.keys(candidate.rules).map(k => [k, 'auto'])) }, candidate.items, startedAt, performance.now() - started);
              return;
            }
            entry.state = 'review'; entry.detection = detection;
          } catch (error) { if (!stillActive()) { this.requeue(job.id, entry.id); return; } entry.state = 'failed'; entry.error = this.describeError(error); }
          const latest = this.get(job.id);
          latest.entries = latest.entries.map(e => e.id === entry.id ? entry : e);
          this.store.saveImportJob(latest);
        }), [siteKey(pending.url)]);
        } finally { this.claimed.delete(pending.id); }
      }
  }
}
