// The discovery adapter's own state: one SQLite file outside the repository and outside every results directory. Each public method
// is one BEGIN IMMEDIATE transaction, so writers serialize on SQLite's lock, and a transaction that touches several findings
// takes them in sorted id order. Findings, records and quarantine rows are never overwritten: a finding's earlier versions stay in history.
//
// How a result moves: a registered revision and a pending event (producer) -> a claim on (scope, suite, run, revision) bound to one
// evidence digest -> a job per (claim, digest, generation) under a fenced lease -> contributions, findings and outbox rows in one commit
// -> an audience's view.
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, claimKeyOf, compareGenerations, contributionKeyOf, contributionProblem, envelopeProblem, sha256, type FindingContribution, type RunDiscoveryRecord, type SuiteId, type TriggerEnvelope } from './contract.ts';
import type { RunContents, RunDigests } from './evidence.ts';
import type { Policy } from './policy.ts';

export const MAX_ATTEMPTS = 3;
export const LEASE_MS = 10 * 60_000;
/** The two gaps of a run nobody read. Finding its results on disk settles either; any other unknown stands. */
export const RESULTS_ELSEWHERE = 'the results are no longer on this machine';
export const RETENTION_ENDED = 'the retention window ended before the analysis';

export interface Revision { scope: string; suite: SuiteId; run_id: string; seq: number; revision: string; manifest_digest: string; evidence_digest: string; verdict_digest: string; results_dir: string; created_at: string; base: string; trials: string; traces: string }
export interface Claim { claim_key: string; scope: string; suite: SuiteId; run_id: string; revision: string; seq: number; evidence_digest: string; verdict_digest: string; active_job: number | null; invalidated: string | null }
export interface Job { job_id: number; claim_key: string; evidence_digest: string; generation: string; state: string; attempts: number; fence: number; lease_until: number | null; last_error: string | null; retention_expires_at: string; trigger_kind: string }
export interface Finding { finding_id: string; scope: string; version: number; state: 'active' | 'retracted' | 'triage'; support_count: number; supporting_keys: string[]; audiences: string[]; fields: Record<string, unknown>; field_versions: Record<string, number>; material_digest: string }
export interface OutboxRow { id: number; finding_id: string; scope: string; version: number; audience: string; kind: 'upsert' | 'tombstone'; field_versions: string; payload: string | null; payload_hash: string | null; state: 'pending' | 'delivered' | 'cancelled'; created_at: string }
/** basis: the measurements the finding rests on (analyst.ts). */
export interface NewContribution { body: FindingContribution; channel: 'record' | 'trace'; basis: string[] }

interface Support { key: string; finding_id: string; channel: 'record' | 'trace'; basis: string }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS revisions(scope TEXT, suite TEXT, run_id TEXT, seq INTEGER, revision TEXT, manifest_digest TEXT, evidence_digest TEXT, verdict_digest TEXT, results_dir TEXT, created_at TEXT, base TEXT, trials TEXT, traces TEXT, PRIMARY KEY(scope, suite, run_id, seq));
CREATE TABLE IF NOT EXISTS events(event_id TEXT PRIMARY KEY, envelope TEXT, state TEXT, reason TEXT, enqueued_at TEXT, picked_up_at TEXT);
CREATE TABLE IF NOT EXISTS claims(claim_key TEXT PRIMARY KEY, scope TEXT, suite TEXT, run_id TEXT, revision TEXT, seq INTEGER, evidence_digest TEXT, verdict_digest TEXT, active_job INTEGER, invalidated TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS jobs(job_id INTEGER PRIMARY KEY AUTOINCREMENT, claim_key TEXT, evidence_digest TEXT, generation TEXT, state TEXT, attempts INTEGER DEFAULT 0, fence INTEGER DEFAULT 0, lease_until INTEGER, last_error TEXT, retention_expires_at TEXT, trigger_kind TEXT, created_at TEXT, UNIQUE(claim_key, evidence_digest, generation));
CREATE TABLE IF NOT EXISTS contributions(key TEXT PRIMARY KEY, claim_key TEXT, scope TEXT, suite TEXT, run_id TEXT, finding_id TEXT, job_id INTEGER, channel TEXT, basis TEXT, body TEXT);
CREATE TABLE IF NOT EXISTS findings(finding_id TEXT PRIMARY KEY, scope TEXT, version INTEGER, state TEXT, body TEXT);
CREATE TABLE IF NOT EXISTS history(finding_id TEXT, version INTEGER, body TEXT, at TEXT, PRIMARY KEY(finding_id, version));
CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, finding_id TEXT, scope TEXT, version INTEGER, audience TEXT, kind TEXT, field_versions TEXT, payload TEXT, payload_hash TEXT, state TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS views(scope TEXT, audience TEXT, finding_id TEXT, version INTEGER, kind TEXT, payload TEXT, PRIMARY KEY(scope, audience, finding_id));
CREATE TABLE IF NOT EXISTS acl(scope TEXT, audience TEXT, PRIMARY KEY(scope, audience));
CREATE TABLE IF NOT EXISTS revocations(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT, finding_id TEXT, audience TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS quarantine(id INTEGER PRIMARY KEY AUTOINCREMENT, claim_key TEXT, reason TEXT, existing_digest TEXT, conflicting_digest TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS gaps(claim_key TEXT, reason TEXT, at TEXT, PRIMARY KEY(claim_key, reason));
CREATE TABLE IF NOT EXISTS records(job_id INTEGER PRIMARY KEY, claim_key TEXT, generation TEXT, body TEXT, sha256 TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS receipts(job_id INTEGER PRIMARY KEY, picked_up_at TEXT, finished_at TEXT, outcome TEXT, code_sha TEXT, skill_sha256 TEXT, adapter_version TEXT, trigger_kind TEXT, autonomous INTEGER);
`;

const iso = (ms: number) => new Date(ms).toISOString();
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class DiscoveryStore {
  readonly db: Database;
  constructor(readonly dir: string, private readonly now: () => number = Date.now) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('the discovery state directory must be a real directory, not a symbolic link');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, 'discovery.sqlite');
    try {
      const st = lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('the discovery database must be a regular file, not a symbolic link');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    this.db = new Database(file, { create: true });
    // Single-file rollback journal with FULL sync: every commit lands in discovery.sqlite with no -wal/-shm sidecars.
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
    this.db.exec(SCHEMA);
    chmodSync(file, 0o600);
  }
  close() { this.db.close(); }
  /** Run fn while no other process on this machine can write. */
  exclusive<T>(fn: () => T): T { return this.tx(fn); }

  private tx<T>(fn: () => T): T { return this.db.transaction(fn).immediate(); }
  private all<T>(sql: string, ...args: Array<string | number | null>): T[] { return this.db.query(sql).all(...args) as T[]; }
  private one<T>(sql: string, ...args: Array<string | number | null>): T | null { return (this.db.query(sql).get(...args) as T | null) ?? null; }
  private run(sql: string, ...args: Array<string | number | null>) { return this.db.query(sql).run(...args).changes; }

  // ---- producer ----

  /** The authoritative revision for a run's results. The same evidence and tool-call logs keep their revision. New ones get the next only when
   *  the caller says they supersede (new trials, a correction); otherwise the current revision comes back and the changed digest is
   *  quarantined when the event is read. */
  registerRevision(r: { scope: string; suite: SuiteId; run_id: string; results_dir: string; digests: RunDigests; contents: RunContents; supersedes: boolean; code: string }): Revision {
    return this.tx(() => {
      const last = this.latestRevision(r.scope, r.suite, r.run_id);
      if (last && ((last.evidence_digest === r.digests.evidence && last.traces === r.contents.traces) || !r.supersedes)) {
        // The same results, moved since they were registered: read them where they are now.
        if (last.evidence_digest !== r.digests.evidence || existsSync(join(last.results_dir, 'manifest.json'))) return last;
        this.run('UPDATE revisions SET results_dir=? WHERE scope=? AND suite=? AND run_id=? AND seq=?', r.results_dir, r.scope, r.suite, r.run_id, last.seq);
        return this.latestRevision(r.scope, r.suite, r.run_id)!;
      }
      const seq = (last?.seq ?? 0) + 1;
      this.run('INSERT INTO revisions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', r.scope, r.suite, r.run_id, seq, `r${seq}.${r.code}`, r.digests.manifest, r.digests.evidence, r.digests.verdict, r.results_dir, iso(this.now()), r.contents.base, JSON.stringify(r.contents.trials), r.contents.traces);
      return this.latestRevision(r.scope, r.suite, r.run_id)!;
    });
  }
  latestRevision(scope: string, suite: SuiteId, runId: string): Revision | null {
    return this.one<Revision>('SELECT * FROM revisions WHERE scope=? AND suite=? AND run_id=? ORDER BY seq DESC LIMIT 1', scope, suite, runId);
  }
  /** The run last registered from a results directory, for a withdrawal after the directory is gone. */
  runAt(resultsDir: string): string | null {
    return this.one<{ run_id: string }>('SELECT run_id FROM revisions WHERE results_dir=? ORDER BY created_at DESC, seq DESC LIMIT 1', resultsDir)?.run_id ?? null;
  }
  /** Store an event as it came, checked only when it is read. Delivering the same one twice stores it once. */
  enqueue(envelope: unknown): { event_id: string; duplicate: boolean } {
    const e = (envelope && typeof envelope === 'object' ? envelope : { malformed: String(envelope).slice(0, 200) }) as Record<string, unknown>;
    const { enqueued_at_utc: _a, retention_expires_at_utc: _b, ...identity } = e;
    const id = sha256(canonicalJson(identity)).slice(0, 32);
    return this.tx(() => ({ event_id: id, duplicate: this.run('INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?)', id, JSON.stringify(e), 'pending', null, iso(this.now()), null) === 0 }));
  }

  // ---- consumer: events to jobs ----

  /** Pending event ids, invalidations first: a withdrawn source stops counting before anything else is read. */
  pendingEvents(): string[] {
    return this.all<{ event_id: string; envelope: string }>("SELECT event_id, envelope FROM events WHERE state='pending' ORDER BY enqueued_at, rowid")
      .map((r) => ({ id: r.event_id, first: (JSON.parse(r.envelope) as TriggerEnvelope).trigger_kind === 'invalidation' }))
      .sort((a, b) => Number(b.first) - Number(a.first)).map((r) => r.id);
  }

  /** Check one event and turn it into a claim and a job. The registry, never the event, says where the results are. */
  accept(eventId: string, policy: Policy, generation: string): string {
    return this.tx(() => {
      const row = this.one<{ envelope: string; state: string }>('SELECT envelope, state FROM events WHERE event_id=?', eventId);
      if (!row || row.state !== 'pending') return 'not_pending';
      if (!policy.available) return 'authorization_unavailable';
      const finish = (state: string, reason: string | null) => { this.run('UPDATE events SET state=?, reason=?, picked_up_at=? WHERE event_id=?', state, reason, iso(this.now()), eventId); return reason ?? state; };
      const e = JSON.parse(row.envelope) as TriggerEnvelope;
      const refuse = (reason: string, key: string, existing?: string, conflicting?: string) => { this.run('INSERT INTO quarantine(claim_key, reason, existing_digest, conflicting_digest, at) VALUES (?,?,?,?,?)', key, reason, existing ?? null, conflicting ?? null, iso(this.now())); return finish('quarantined', reason); };
      const bad = envelopeProblem(e);
      if (bad) return refuse(bad, 'refused');
      const scope = policy.scopes.get(e.scope);
      if (!scope || !scope.producers.has(e.producer_id)) return refuse('unauthorized_producer', 'refused');
      const key = claimKeyOf(e.scope, e.suite, e.run_id, e.authoritative_revision);
      const rev = this.one<Revision>('SELECT * FROM revisions WHERE scope=? AND suite=? AND run_id=? AND revision=?', e.scope, e.suite, e.run_id, e.authoritative_revision);
      if (!rev) return refuse('unknown_revision', key);
      if (rev.evidence_digest !== e.evidence_digest) return refuse('conflicting_evidence_digest', key, rev.evidence_digest, e.evidence_digest);
      this.run('INSERT OR IGNORE INTO claims VALUES (?,?,?,?,?,?,?,?,?,?,?)', key, e.scope, e.suite, e.run_id, e.authoritative_revision, rev.seq, rev.evidence_digest, rev.verdict_digest, null, null, iso(this.now()));
      if (e.trigger_kind === 'invalidation') {
        this.run("UPDATE claims SET invalidated=? WHERE scope=? AND suite=? AND run_id=? AND seq<=?", e.explicit_invalidation_reason!, e.scope, e.suite, e.run_id, rev.seq);
        this.run("UPDATE jobs SET state='cancelled' WHERE state IN ('queued','leased') AND claim_key IN (SELECT claim_key FROM claims WHERE scope=? AND suite=? AND run_id=? AND seq<=?)", e.scope, e.suite, e.run_id, rev.seq);
        const gone = [...this.all<{ key: string; finding_id: string }>('SELECT c.key, c.finding_id FROM contributions c JOIN claims k ON k.claim_key=c.claim_key WHERE k.scope=? AND k.suite=? AND k.run_id=? AND k.seq<=?', e.scope, e.suite, e.run_id, rev.seq), ...this.supportWithin(rev)];
        for (const g of gone) this.run('DELETE FROM contributions WHERE key=?', g.key);
        this.recompute(gone.map((g) => g.finding_id), policy);
        return finish('done', null);
      }
      if (this.one<Claim>('SELECT * FROM claims WHERE claim_key=?', key)!.invalidated) return refuse('source_explicitly_invalidated', key);
      if (this.latestRevision(e.scope, e.suite, e.run_id)!.seq > rev.seq) return finish('done', 'superseded_revision');
      const added = this.run('INSERT OR IGNORE INTO jobs(claim_key, evidence_digest, generation, state, retention_expires_at, trigger_kind, created_at) VALUES (?,?,?,?,?,?,?)', key, rev.evidence_digest, generation, 'queued', e.retention_expires_at_utc, e.trigger_kind, iso(this.now()));
      return finish('done', added ? null : 'already_analysed_or_queued');
    });
  }

  /** Analyse a run's current revision again with another generation. Asked for by name; no event does it. */
  backfill(r: Revision, generation: string, retentionExpiresAt: string): boolean {
    const key = claimKeyOf(r.scope, r.suite, r.run_id, r.revision);
    return this.tx(() => {
      const c = this.claim(key);
      if (!c || c.invalidated) return false;
      return this.run('INSERT OR IGNORE INTO jobs(claim_key, evidence_digest, generation, state, retention_expires_at, trigger_kind, created_at) VALUES (?,?,?,?,?,?,?)', key, r.evidence_digest, generation, 'queued', retentionExpiresAt, 'retrospective', iso(this.now())) > 0;
    });
  }

  // ---- consumer: jobs ----

  /** The next job, under a new fence. A lease that ran out is taken over; after MAX_ATTEMPTS the job is failed, in sight. */
  lease(leaseMs = LEASE_MS): Job | null {
    return this.tx(() => {
      const now = this.now();
      this.run("UPDATE jobs SET state='failed', last_error=COALESCE(last_error, 'lease expired') WHERE state='leased' AND lease_until<? AND attempts>=?", now, MAX_ATTEMPTS);
      const j = this.one<Job>("SELECT * FROM jobs WHERE state='queued' OR (state='leased' AND lease_until<?) ORDER BY job_id LIMIT 1", now);
      if (!j) return null;
      this.run("UPDATE jobs SET state='leased', attempts=attempts+1, fence=fence+1, lease_until=? WHERE job_id=?", now + leaseMs, j.job_id);
      this.run('INSERT OR IGNORE INTO receipts(job_id, picked_up_at, trigger_kind) VALUES (?,?,?)', j.job_id, iso(now), j.trigger_kind);
      return this.job(j.job_id);
    });
  }
  job(id: number): Job | null { return this.one<Job>('SELECT * FROM jobs WHERE job_id=?', id); }
  claim(key: string): Claim | null { return this.one<Claim>('SELECT * FROM claims WHERE claim_key=?', key); }
  private revisionOf(c: Claim): Revision { return this.one<Revision>('SELECT * FROM revisions WHERE scope=? AND suite=? AND run_id=? AND seq=?', c.scope, c.suite, c.run_id, c.seq)!; }
  resultsDirOf(c: Claim): string { return this.revisionOf(c).results_dir; }

  /** Support from other readings of this revision's trials: a shard analysed before its merged run. */
  private supportWithin(r: Revision): Support[] {
    const trials = new Set(JSON.parse(r.trials) as string[]);
    const others = this.all<{ claim_key: string; trials: string }>('SELECT DISTINCT k.claim_key, o.trials FROM contributions c JOIN claims k ON k.claim_key=c.claim_key JOIN revisions o ON o.scope=k.scope AND o.suite=k.suite AND o.run_id=k.run_id AND o.seq=k.seq WHERE o.scope=? AND o.suite=? AND o.base=? AND o.run_id<>?', r.scope, r.suite, r.base, r.run_id);
    return others.filter((o) => { const ids = JSON.parse(o.trials) as string[]; return ids.length > 0 && ids.every((t) => trials.has(t)); })
      .flatMap((o) => this.all<Support>('SELECT key, finding_id, channel, basis FROM contributions WHERE claim_key=?', o.claim_key));
  }
  /** Whether another reading already counts all of this revision's trials, or was withdrawn with them in it. A withdrawn revision that has a newer one decides nothing. */
  private coveredElsewhere(r: Revision): boolean {
    const ids = JSON.parse(r.trials) as string[];
    return ids.length > 0 && this.all<{ trials: string }>('SELECT o.trials FROM claims k JOIN revisions o ON o.scope=k.scope AND o.suite=k.suite AND o.run_id=k.run_id AND o.seq=k.seq WHERE o.scope=? AND o.suite=? AND o.base=? AND o.run_id<>? AND (CASE WHEN k.invalidated IS NULL THEN k.active_job IS NOT NULL ELSE NOT EXISTS (SELECT 1 FROM revisions n WHERE n.scope=k.scope AND n.suite=k.suite AND n.run_id=k.run_id AND n.seq>k.seq) END)', r.scope, r.suite, r.base, r.run_id)
      .some((o) => { const theirs = new Set(JSON.parse(o.trials) as string[]); return ids.every((t) => theirs.has(t)); });
  }

  /** An attempt that threw: back to the queue, or failed for good after MAX_ATTEMPTS. */
  fail(job: Job, error: string): void {
    this.tx(() => { this.run("UPDATE jobs SET state=CASE WHEN attempts>=? THEN 'failed' ELSE 'queued' END, last_error=?, lease_until=NULL WHERE job_id=? AND fence=? AND state='leased'", MAX_ATTEMPTS, error.slice(0, 300), job.job_id, job.fence); });
  }
  /** Something outside the run is missing (the skill, say): the gap is recorded and the job waits, with the attempt given back. */
  block(job: Job, reason: string): void {
    this.tx(() => {
      this.run("UPDATE jobs SET state='queued', attempts=attempts-1, last_error=?, lease_until=NULL WHERE job_id=? AND fence=? AND state='leased'", reason, job.job_id, job.fence);
      this.run('INSERT OR IGNORE INTO gaps VALUES (?,?,?)', job.claim_key, reason, iso(this.now()));
    });
  }

  /** Commit one analysis. outcome "unknown" stores the record and changes no finding. A completed analysis replaces this run's earlier
   *  support, whatever generation, revision or shard gave it, except support resting on a measurement the new analysis did not have. */
  commit(job: Job, a: { outcome: 'completed' | 'unknown'; verdict_after: string | null; contributions: NewContribution[]; seen: string[]; record: RunDiscoveryRecord; policy: Policy; receipt: { code_sha: string; skill_sha256: string; adapter_version: string; autonomous: boolean } }): string {
    return this.tx(() => {
      const j = this.job(job.job_id);
      if (!j || j.state !== 'leased' || j.fence !== job.fence) return 'fenced_out';
      const c = this.claim(j.claim_key)!;
      const end = (state: string, outcome: string) => {
        this.run('UPDATE jobs SET state=?, last_error=?, lease_until=NULL WHERE job_id=?', state, state === 'refused' ? outcome : null, j.job_id);
        this.run('UPDATE receipts SET finished_at=?, outcome=?, code_sha=?, skill_sha256=?, adapter_version=?, autonomous=? WHERE job_id=?', iso(this.now()), outcome, a.receipt.code_sha, a.receipt.skill_sha256, a.receipt.adapter_version, a.receipt.autonomous ? 1 : 0, j.job_id);
        return outcome;
      };
      const scope = a.policy.scopes.get(c.scope);
      if (!a.policy.available || !scope) { this.run("UPDATE jobs SET state='queued', attempts=attempts-1, last_error='authorization_unavailable', lease_until=NULL WHERE job_id=?", j.job_id); return 'authorization_unavailable'; }
      if (c.invalidated) return end('cancelled', 'source_explicitly_invalidated');
      if (this.latestRevision(c.scope, c.suite, c.run_id)!.seq > c.seq) return end('superseded', 'superseded_revision');
      // The newer generation stands, whichever was queued or finished last; job order decides only between equals.
      if (c.active_job !== null && (compareGenerations(this.job(c.active_job)!.generation, j.generation) || c.active_job - j.job_id) > 0) return end('superseded', 'superseded_generation');
      const rev = this.revisionOf(c);
      if (this.coveredElsewhere(rev)) return end('superseded', 'covered_by_another_reading');
      if (a.verdict_after !== null && a.verdict_after !== c.verdict_digest) return end('refused', 'verdict_changed_since_claim');
      for (const n of a.contributions) {
        const p = contributionProblem(n.body, c, scope.audiences, a.policy.deny);
        if (p) return end('refused', p);
      }
      const body = JSON.stringify(a.record);
      this.run('INSERT OR REPLACE INTO records VALUES (?,?,?,?,?,?)', j.job_id, c.claim_key, j.generation, body, sha256(body), iso(this.now()));
      if (a.outcome === 'unknown') return end('unknown', 'unknown');
      const prior = [...this.all<Support>('SELECT key, finding_id, channel, basis FROM contributions WHERE scope=? AND suite=? AND run_id=?', c.scope, c.suite, c.run_id), ...this.supportWithin(rev)];
      const fresh = new Set(a.contributions.map((n) => n.body.canonical_finding_id)), seen = new Set(a.seen), trials = new Set(JSON.parse(rev.trials) as string[]);
      // A trial the revision no longer has was removed on purpose, so it holds nothing back.
      for (const p of prior) if (fresh.has(p.finding_id) || (JSON.parse(p.basis) as string[]).every((m) => seen.has(m) || !trials.has(m.slice(m.indexOf(':') + 1)))) this.run('DELETE FROM contributions WHERE key=?', p.key);
      for (const n of a.contributions) this.run('INSERT INTO contributions VALUES (?,?,?,?,?,?,?,?,?,?)', contributionKeyOf(c.claim_key, j.generation, n.body.canonical_finding_id), c.claim_key, c.scope, c.suite, c.run_id, n.body.canonical_finding_id, j.job_id, n.channel, JSON.stringify(n.basis), JSON.stringify(n.body));
      this.run('UPDATE claims SET active_job=? WHERE claim_key=?', j.job_id, c.claim_key);
      this.recompute([...prior.map((p) => p.finding_id), ...fresh], a.policy);
      return end('done', a.contributions.length ? 'committed' : 'committed_zero');
    });
  }

  // ---- findings ----

  finding(id: string): Finding | null { const r = this.one<{ body: string }>('SELECT body FROM findings WHERE finding_id=?', id); return r ? (JSON.parse(r.body) as Finding) : null; }
  findings(): Finding[] { return this.all<{ body: string }>('SELECT body FROM findings ORDER BY finding_id').map((r) => JSON.parse(r.body) as Finding); }

  /** Rebuild findings from the contributions that remain. A finding nobody could tell apart from before gets no new version. */
  private recompute(ids: string[], policy: Policy): void {
    for (const id of [...new Set(ids)].sort(byId)) {
      const prev = this.finding(id);
      const rows = this.all<{ key: string; body: string }>('SELECT key, body FROM contributions WHERE finding_id=? ORDER BY key', id).map((r) => ({ key: r.key, c: JSON.parse(r.body) as FindingContribution }));
      if (!rows.length) {
        if (!prev || prev.state === 'retracted') continue;
        const allowed = policy.scopes.get(prev.scope)?.audiences ?? new Set<string>();
        this.save({ ...prev, version: prev.version + 1, state: 'retracted', support_count: 0, supporting_keys: [], fields: { ...prev.fields, state: 'retracted' }, field_versions: { ...prev.field_versions, state: (prev.field_versions.state ?? 0) + 1 }, material_digest: 'retracted' }, prev.audiences.filter((x) => allowed.has(x)), 'tombstone');
        continue;
      }
      const lead = rows[0]!.c, union = (f: (c: FindingContribution) => string[]) => [...new Set(rows.flatMap((r) => f(r.c)))].sort(byId);
      const allowed = policy.scopes.get(lead.scope)?.audiences ?? new Set<string>();
      const audiences = union((c) => c.audience_scopes).filter((x) => allowed.has(x));
      const state = rows.some((r) => r.c.uncertain_match) ? 'triage' as const : 'active' as const;
      const { canonical_finding_id: _i, scope: _s, suite: _u, run_id: _r, authoritative_revision: _v, analysis_generation: _g, audience_scopes: _a, sealed_redaction_checked: _c, uncertain_match: _m, ...rest } = lead;
      const fields: Record<string, unknown> = {
        ...rest, state, support_count: rows.length, suites: union((c) => [c.suite]), observed: rows.map((r) => ({ suite: r.c.suite, run_id: r.c.run_id, revision: r.c.authoritative_revision, observed: r.c.observed, counts: r.c.counts })),
        affected_pins: union((c) => c.affected_pins), safe_source_pointers: union((c) => c.safe_source_pointers),
        counts: rows.reduce((n, r) => ({ eligible_trials: n.eligible_trials + r.c.counts.eligible_trials, inspected_traces: n.inspected_traces + r.c.counts.inspected_traces, missing_evidence: n.missing_evidence + r.c.counts.missing_evidence }), { eligible_trials: 0, inspected_traces: 0, missing_evidence: 0 }),
      };
      const material = sha256(canonicalJson({ fields, audiences }));
      if (prev && prev.material_digest === material) { this.run('UPDATE findings SET body=? WHERE finding_id=?', JSON.stringify({ ...prev, supporting_keys: rows.map((r) => r.key) }), id); continue; }
      const versions = { ...(prev?.field_versions ?? {}) };
      for (const [k, v] of Object.entries(fields)) if (!prev || canonicalJson(prev.fields[k]) !== canonicalJson(v)) versions[k] = (versions[k] ?? 0) + 1;
      this.save({ finding_id: id, scope: lead.scope, version: (prev?.version ?? 0) + 1, state, support_count: rows.length, supporting_keys: rows.map((r) => r.key), audiences, fields, field_versions: versions, material_digest: material }, audiences, 'upsert');
    }
  }
  private save(f: Finding, audiences: string[], kind: OutboxRow['kind']): void {
    const body = JSON.stringify(f), at = iso(this.now());
    this.run('INSERT INTO findings VALUES (?,?,?,?,?) ON CONFLICT(finding_id) DO UPDATE SET version=excluded.version, state=excluded.state, body=excluded.body', f.finding_id, f.scope, f.version, f.state, body);
    this.run('INSERT INTO history VALUES (?,?,?,?)', f.finding_id, f.version, body, at);
    const payload = kind === 'upsert' ? canonicalJson(f.fields) : null;
    for (const a of audiences) this.run('INSERT INTO outbox(finding_id, scope, version, audience, kind, field_versions, payload, payload_hash, state, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)', f.finding_id, f.scope, f.version, a, kind, JSON.stringify(f.field_versions), payload, payload ? sha256(payload) : null, 'pending', at);
  }

  // ---- audiences ----

  /** Apply the current audience list. A removed audience loses its view and its undelivered messages in this transaction, whoever else
   *  still supports the finding; the access controller gets a row with no content, and the audience itself gets nothing. */
  applyAcl(policy: Policy): { revoked: number; cancelled: number } {
    if (!policy.available) return { revoked: 0, cancelled: 0 };
    return this.tx(() => {
      let revoked = 0, cancelled = 0;
      for (const old of this.all<{ scope: string; audience: string }>('SELECT scope, audience FROM acl ORDER BY scope, audience')) {
        if (policy.scopes.get(old.scope)?.audiences.has(old.audience)) continue;
        const held = this.findings().filter((f) => f.scope === old.scope && f.audiences.includes(old.audience)).map((f) => f.finding_id);
        for (const id of held) this.run('INSERT INTO revocations(scope, finding_id, audience, at) VALUES (?,?,?,?)', old.scope, id, old.audience, iso(this.now()));
        revoked += held.length;
        cancelled += this.run("UPDATE outbox SET state='cancelled', payload=NULL WHERE scope=? AND audience=? AND state='pending'", old.scope, old.audience);
        this.run('DELETE FROM views WHERE scope=? AND audience=?', old.scope, old.audience);
        this.run('DELETE FROM acl WHERE scope=? AND audience=?', old.scope, old.audience);
        this.recompute(held.filter((id) => this.finding(id)!.state !== 'retracted'), policy);
      }
      for (const [scope, s] of policy.scopes) {
        const added = [...s.audiences].filter((a) => this.run('INSERT OR IGNORE INTO acl VALUES (?,?)', scope, a) > 0);
        // An audience that was removed and is back gets the findings it had been cleared for.
        if (added.length) this.recompute(this.findings().filter((f) => f.scope === scope && f.state !== 'retracted').map((f) => f.finding_id), policy);
      }
      return { revoked, cancelled };
    });
  }

  outbox(): OutboxRow[] { return this.all<OutboxRow>('SELECT * FROM outbox ORDER BY id'); }
  /** Put one message in its audience's view. Only a newer version changes a view, so a repeat or a late message does nothing. */
  deliver(id: number, policy: Policy): 'applied' | 'stale' | 'cancelled' | 'authorization_unavailable' {
    return this.tx(() => {
      const o = this.one<OutboxRow>('SELECT * FROM outbox WHERE id=?', id)!;
      if (o.state === 'cancelled') return 'cancelled';
      if (!policy.available) return 'authorization_unavailable';
      if (!policy.scopes.get(o.scope)?.audiences.has(o.audience) || (o.payload !== null && policy.deny.some((d) => d.test(o.payload!)))) { this.run("UPDATE outbox SET state='cancelled', payload=NULL WHERE id=?", id); return 'cancelled'; }
      const changed = this.run('INSERT INTO views VALUES (?,?,?,?,?,?) ON CONFLICT(scope, audience, finding_id) DO UPDATE SET version=excluded.version, kind=excluded.kind, payload=excluded.payload WHERE excluded.version > views.version', o.scope, o.audience, o.finding_id, o.version, o.kind, o.payload);
      this.run("UPDATE outbox SET state='delivered' WHERE id=?", id);
      return changed ? 'applied' : 'stale';
    });
  }
  /** What an audience may read now. The policy is checked at the read, so a removed audience or a new deny pattern counts before the next worker runs. */
  view(scope: string, audience: string, policy: Policy): Array<{ finding_id: string; version: number; kind: string; payload: string | null }> {
    if (!policy.available || !policy.scopes.get(scope)?.audiences.has(audience)) return [];
    return this.all<{ finding_id: string; version: number; kind: string; payload: string | null }>('SELECT finding_id, version, kind, payload FROM views WHERE scope=? AND audience=? ORDER BY finding_id', scope, audience)
      .filter((v) => v.payload === null || !policy.deny.some((d) => d.test(v.payload!)));
  }

  // ---- reading the state ----

  records(): Array<{ job_id: number; claim_key: string; generation: string; body: string; sha256: string; at: string }> { return this.all('SELECT * FROM records ORDER BY job_id'); }
  receipts(): Array<Record<string, unknown>> { return this.all('SELECT * FROM receipts ORDER BY job_id'); }
  quarantined(): Array<{ claim_key: string; reason: string; existing_digest: string | null; conflicting_digest: string | null }> { return this.all('SELECT claim_key, reason, existing_digest, conflicting_digest FROM quarantine ORDER BY id'); }
  revocations(): Array<Record<string, unknown>> { return this.all('SELECT * FROM revocations ORDER BY id'); }
  gaps(): Array<{ claim_key: string; reason: string }> { return this.all('SELECT claim_key, reason FROM gaps ORDER BY claim_key, reason'); }
  jobs(): Job[] { return this.all<Job>('SELECT * FROM jobs ORDER BY job_id'); }
  /** Whether the run's latest revision has a completed analysis (done) or was invalidated. */
  hasCompleted(r: Revision, generation: string): boolean {
    const key = claimKeyOf(r.scope, r.suite, r.run_id, r.revision);
    return !!this.one("SELECT 1 FROM jobs WHERE claim_key=? AND generation=? AND state='done'", key, generation) || !!this.claim(key)?.invalidated;
  }
  /** Whether the run's latest revision has a finished analysis of this generation (completed, or known to be unknown). */
  analysed(r: Revision, generation: string): boolean {
    return this.hasCompleted(r, generation) || !!this.one("SELECT 1 FROM jobs WHERE claim_key=? AND generation=? AND state='unknown'", claimKeyOf(r.scope, r.suite, r.run_id, r.revision), generation);
  }
  /** Results still on disk may still be read, so the work waiting on them does not run out of time while the switch is off or the skill is missing. */
  renew(r: Revision, until: string): void {
    this.tx(() => {
      this.run("UPDATE jobs SET retention_expires_at=? WHERE claim_key=? AND state IN ('queued','leased') AND retention_expires_at<?", until, claimKeyOf(r.scope, r.suite, r.run_id, r.revision), until);
      for (const e of this.all<{ event_id: string; envelope: string }>("SELECT event_id, envelope FROM events WHERE state='pending'")) {
        const v = JSON.parse(e.envelope) as TriggerEnvelope;
        if (v.run_id === r.run_id && v.scope === r.scope && v.suite === r.suite && v.authoritative_revision === r.revision && v.retention_expires_at_utc < until) this.run('UPDATE events SET envelope=? WHERE event_id=?', JSON.stringify({ ...v, retention_expires_at_utc: until }), e.event_id);
      }
    });
  }
  /** Whether the run ended unknown only because nobody read its results. */
  unread(r: Revision, generation: string): boolean {
    const key = claimKeyOf(r.scope, r.suite, r.run_id, r.revision), c = this.claim(key);
    const held = this.one<{ body: string }>("SELECT r.body FROM records r JOIN jobs j ON j.job_id=r.job_id WHERE j.claim_key=? AND j.generation=? AND j.state='unknown'", key, generation);
    return !!c && !c.invalidated && !!held && (JSON.parse(held.body) as RunDiscoveryRecord).evidence_gaps.some((g) => g === RESULTS_ELSEWHERE || g === RETENTION_ENDED);
  }
  /** Whether a run that supported this version of a finding no longer does. A version this store never had counts as lost. */
  supportLost(id: string, version: number): boolean {
    const was = this.one<{ body: string }>('SELECT body FROM history WHERE finding_id=? AND version=?', id, version), is = this.finding(id);
    if (!was || !is) return true;
    const runs = (f: Finding) => (f.fields.observed as Array<{ suite: string; run_id: string; revision: string }>).map((o) => `${o.suite}|${o.run_id}|${o.revision}`);
    const now = new Set(is.state === 'retracted' ? [] : runs(is));
    return runs(JSON.parse(was.body) as Finding).some((k) => !now.has(k));
  }
  latestRevisions(): Revision[] { return this.all<Revision>('SELECT * FROM revisions r WHERE seq=(SELECT MAX(seq) FROM revisions o WHERE o.scope=r.scope AND o.suite=r.suite AND o.run_id=r.run_id) ORDER BY scope, suite, run_id'); }
  /** Whether this revision was withdrawn, or a withdrawal of it is waiting to be read. */
  withdrawn(r: Revision): boolean {
    return !!this.claim(claimKeyOf(r.scope, r.suite, r.run_id, r.revision))?.invalidated
      || !!this.one("SELECT 1 FROM events WHERE state='pending' AND json_extract(envelope,'$.trigger_kind')='invalidation' AND json_extract(envelope,'$.scope')=? AND json_extract(envelope,'$.suite')=? AND json_extract(envelope,'$.run_id')=? AND json_extract(envelope,'$.authoritative_revision')=?", r.scope, r.suite, r.run_id, r.revision);
  }
  /** Whether this revision's own results were ever found. A restored one has no event until they are. */
  found(r: Revision): boolean {
    return !!this.one("SELECT 1 FROM events WHERE json_extract(envelope,'$.scope')=? AND json_extract(envelope,'$.suite')=? AND json_extract(envelope,'$.run_id')=? AND json_extract(envelope,'$.authoritative_revision')=? AND json_extract(envelope,'$.evidence_digest')=?", r.scope, r.suite, r.run_id, r.revision, r.evidence_digest);
  }
  /** Count a withdrawn revision's results again, as the run's next revision: a withdrawal is never undone in place. */
  restore(r: Revision, code: string): void {
    this.tx(() => {
      const seq = this.latestRevision(r.scope, r.suite, r.run_id)!.seq + 1;
      this.run('INSERT INTO revisions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', r.scope, r.suite, r.run_id, seq, `r${seq}.${code}`, r.manifest_digest, r.evidence_digest, r.verdict_digest, r.results_dir, iso(this.now()), r.base, r.trials, r.traces);
    });
  }
  /** Requeue a run whose results were found after nobody could read them. */
  requeueUnknown(r: Revision, generation: string, resultsDir: string, retentionExpiresAt: string): boolean {
    const key = claimKeyOf(r.scope, r.suite, r.run_id, r.revision);
    return this.tx(() => {
      if (!this.unread(r, generation)) return false;
      const changed = this.run("UPDATE jobs SET state='queued', attempts=0, last_error=NULL, lease_until=NULL, retention_expires_at=? WHERE claim_key=? AND generation=? AND state='unknown'", retentionExpiresAt, key, generation);
      if (changed > 0 && r.results_dir !== resultsDir) {
        this.run('UPDATE revisions SET results_dir=? WHERE scope=? AND suite=? AND run_id=? AND seq=?', resultsDir, r.scope, r.suite, r.run_id, r.seq);
      }
      return changed > 0;
    });
  }
  status(): Record<string, unknown> {
    const count = (table: string, col: string) => Object.fromEntries(this.all<{ k: string; n: number }>(`SELECT ${col} k, COUNT(*) n FROM ${table} GROUP BY ${col}`).map((r) => [r.k, r.n]));
    return { events: count('events', 'state'), jobs: count('jobs', 'state'), findings: count('findings', 'state'), outbox: count('outbox', 'state'), quarantine: count('quarantine', 'reason'), gaps: this.gaps().length, failed: this.jobs().filter((j) => j.state === 'failed' || j.state === 'refused').map((j) => ({ job: j.job_id, claim: j.claim_key, attempts: j.attempts, error: j.last_error })) };
  }
}
