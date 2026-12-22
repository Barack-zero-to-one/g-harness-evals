// Withdrawals and corrections on their way to the nightly job. Each one is a small file of its own on the project drive, under a name nobody
// else writes, so a machine that is cloned, restored or replaced never takes one back. A record names the run, not only the bytes it had: two
// machines can hold different results for one run. The newest record that covers a run decides whether what the nightly job holds still counts.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, sha256, type SuiteId } from './contract.ts';
import { assertPrivateTarget, codeSha, withdrawRevision, writePrivateAtomic } from './enqueue.ts';
import { runContents, type RunDigests, type RunManifest } from './evidence.ts';
import type { Policy } from './policy.ts';
import type { DiscoveryStore, Revision } from './store.ts';

/** withdrawn: the run no longer counts. current: only the results with this evidence digest and these tool-call logs count. */
export interface Change { schema_version: 1; at_utc: string; kind: 'withdrawn' | 'current'; scope: string; suite: SuiteId; run_id: string; base: string; trials: string[]; evidence_digest: string; traces: string; producer_id: string; reason: string | null }
/** newest: the records of each run and its shards, newest first. */
export interface Changes { read: number; unreadable: string[]; newest: Map<string, Change[]> }
type Results = Pick<Revision, 'scope' | 'suite' | 'run_id' | 'base' | 'evidence_digest' | 'traces'> & { trials: string[] };

const NO_LOGS = sha256(canonicalJson([]));
const groupOf = (r: { scope: string; suite: string; base: string }): string => sha256(canonicalJson([r.scope, r.suite, r.base])).slice(0, 16);
const resultsOf = (r: Revision): Results => ({ ...r, trials: JSON.parse(r.trials) as string[] });

/** Write one record. Its time is later than every record of the run already here, so a slow clock cannot put it behind one its writer could see. */
export function recordChange(dir: string, rev: Revision, c: { kind: Change['kind']; producer: string; reason?: string; trials?: string[] }, now = Date.now()): Change {
  const group = groupOf(rev), names = existsSync(dir) ? readdirSync(dir) : [];
  const at = names.reduce((t, f) => Math.max(t, f.startsWith(`${group}-`) ? (Number(f.split('-')[1]) || 0) + 1 : 0), now);
  const change: Change = { schema_version: 1, at_utc: new Date(at).toISOString(), kind: c.kind, scope: rev.scope, suite: rev.suite, run_id: rev.run_id, base: rev.base, trials: [...new Set([...resultsOf(rev).trials, ...(c.trials ?? [])])].sort(), evidence_digest: rev.evidence_digest, traces: rev.traces, producer_id: c.producer, reason: c.reason ?? null };
  writePrivateAtomic(join(dir, `${group}-${String(at).padStart(13, '0')}-${randomBytes(8).toString('hex')}.json`), JSON.stringify(change) + '\n');
  return change;
}

function parseChange(text: string): Change {
  const c = JSON.parse(text) as Change;
  const ok = c.schema_version === 1 && (c.kind === 'withdrawn' || c.kind === 'current') && Number.isFinite(Date.parse(c.at_utc)) && Array.isArray(c.trials) && c.trials.every((t) => typeof t === 'string')
    && [c.scope, c.suite, c.run_id, c.base, c.evidence_digest, c.traces, c.producer_id].every((v) => typeof v === 'string' && v);
  if (!ok) throw new Error('not a change record');
  return c;
}

/** Read every record. One that cannot be read is named, never skipped quietly: it may be a withdrawal. */
export function readChanges(dir: string, policy: Policy): Changes {
  const out: Changes = { read: 0, unreadable: [], newest: new Map() };
  if (!existsSync(dir)) return out;
  const found: Array<{ name: string; c: Change }> = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    try { found.push({ name, c: parseChange(readFileSync(assertPrivateTarget(join(dir, name), 'file'), 'utf8')) }); } catch { out.unreadable.push(name); }
  }
  out.read = found.length;
  found.sort((a, b) => Date.parse(b.c.at_utc) - Date.parse(a.c.at_utc) || (a.name < b.name ? 1 : -1));
  for (const { c } of found) if (policy.scopes.get(c.scope)?.producers.has(c.producer_id)) out.newest.set(groupOf(c), [...(out.newest.get(groupOf(c)) ?? []), c]);
  return out;
}

type Bytes = Pick<Results, 'evidence_digest' | 'traces'>;
/** A copy without its tool-call logs is still the same results. */
const same = (a: Bytes, b: Bytes): boolean => a.evidence_digest === b.evidence_digest && (a.traces === b.traces || a.traces === NO_LOGS || b.traces === NO_LOGS);
/** Whether a record says exactly these results count. */
const names = (c: Change, r: Bytes): boolean => c.kind === 'current' && same(c, r);

/** The newest record that covers these results: one for the same run, or for a reading that holds all of their trials (a copy in another folder, a
 *  shard). A correction that names what was just withdrawn changed nothing, so the withdrawal stands, as it does in one machine's store. */
function rulingOn(changes: Changes, r: Results): Change | null {
  const own = new Set(r.trials), about = (changes.newest.get(groupOf(r)) ?? []).filter((c) => c.run_id === r.run_id || (own.size > 0 && own.isSubsetOf(new Set(c.trials))));
  const c = about[0], before = c && about.find((x) => !names(x, c));
  return c && before?.kind === 'withdrawn' && same(before, c) ? before : c ?? null;
}

/** Whether the results in a directory are the ones the newest record names, in place of the revision held here. */
export function replacedBy(changes: Changes, held: Revision, dir: string, manifest: RunManifest, digests: RunDigests): boolean {
  const c = rulingOn(changes, resultsOf(held));
  return !!c && !names(c, held) && c.evidence_digest === digests.evidence && names(c, { evidence_digest: digests.evidence, traces: runContents(dir, manifest).traces });
}

/** Make this store agree with the newest record for each run it holds: withdraw what no longer counts, and bring back what counts again. */
export function applyChanges(store: DiscoveryStore, changes: Changes, now: number): { withdrawn: number; restored: number } {
  const n = { withdrawn: 0, restored: 0 };
  for (const rev of store.latestRevisions()) {
    const c = rulingOn(changes, resultsOf(rev));
    if (!c || names(c, rev) !== store.withdrawn(rev)) continue;
    if (names(c, rev)) { store.restore(rev, codeSha()); n.restored += 1; } else { withdrawRevision(store, rev, c.kind === 'withdrawn' ? c.reason || 'withdrawn' : 'replaced by a correction', now); n.withdrawn += 1; }
  }
  return n;
}

/** Runs left out because the results their newest correction names are not here. */
export function awaitingResults(store: DiscoveryStore, changes: Changes): string[] {
  const held = store.latestRevisions(), waiting = new Set<string>();
  for (const rev of held) {
    const c = rulingOn(changes, resultsOf(rev));
    if (c?.kind === 'current' && !held.some((r) => groupOf(r) === groupOf(rev) && names(c, r) && store.found(r))) waiting.add(c.run_id);
  }
  return [...waiting].sort();
}
