// Withdrawals and corrections on their way to the nightly job. Each one is a small file of its own on the project drive, under a name nobody
// else writes and never rewritten, so a machine that is cloned, restored or replaced takes none back.
//
// The rule for one results folder: the newest record about it decides. A record is about a folder when it names the same run or shares a trial
// with it, so a copy, a shard and a merged run holding withdrawn trials are all covered. The answer depends only on the folder and the
// records, never on what an earlier night held.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SUITE, canonicalJson, sha256, type SuiteId } from './contract.ts';
import { SCOPE, assertPrivateTarget, writePrivateAtomic } from './enqueue.ts';
import type { Policy } from './policy.ts';

/** withdrawn: these trials no longer count. current: they count only from results with this evidence digest and these tool-call logs. */
export interface Change { schema_version: 1; at_utc: string; kind: 'withdrawn' | 'current'; scope: string; suite: SuiteId; run_id: string; base: string; trials: string[]; evidence_digest: string; traces: string; producer_id: string; reason: string | null }
/** What one results folder holds: its run key, the manifest's run id, its trials and the digests of its records and tool-call logs. */
export interface Results { run_id: string; base: string; trials: string[]; evidence_digest: string; traces: string }
/** unreadable: also the ones that are gone. names: every record that should be here. ignored: records whose producer the policy does not name. of: the records of one
 *  manifest run id, newest first. */
export interface Changes { read: number; names: string[]; unreadable: string[]; ignored: string[]; of: ReadonlyMap<string, readonly Change[]> }

export const NO_LOGS = sha256(canonicalJson([]));

/** Write one record and return its path. Its time is later than every record of the run already here, so a slow clock cannot put it behind one its writer could see. */
export function recordChange(dir: string, r: Results, c: { kind: Change['kind']; producer: string; reason?: string }, now = Date.now()): string {
  const group = sha256(canonicalJson([SCOPE, SUITE, r.base])).slice(0, 16), names = existsSync(dir) ? readdirSync(dir) : [];
  const at = names.reduce((t, f) => Math.max(t, f.startsWith(`${group}-`) ? (Number(f.split('-')[1]) || 0) + 1 : 0), now);
  const change: Change = { schema_version: 1, at_utc: new Date(at).toISOString(), kind: c.kind, scope: SCOPE, suite: SUITE, run_id: r.run_id, base: r.base, trials: [...new Set(r.trials)].sort(), evidence_digest: r.evidence_digest, traces: r.traces, producer_id: c.producer, reason: c.reason ?? null };
  return writePrivateAtomic(join(dir, `${group}-${String(at).padStart(13, '0')}-${randomBytes(8).toString('hex')}.json`), JSON.stringify(change) + '\n');
}

function parseChange(text: string): Change {
  const c = JSON.parse(text) as Change;
  const ok = c.schema_version === 1 && (c.kind === 'withdrawn' || c.kind === 'current') && Number.isFinite(Date.parse(c.at_utc)) && Array.isArray(c.trials) && c.trials.every((t) => typeof t === 'string')
    && [c.scope, c.suite, c.run_id, c.base, c.evidence_digest, c.traces, c.producer_id].every((v) => typeof v === 'string' && v);
  if (!ok) throw new Error('not a change record');
  return c;
}

/** Read every record. One that cannot be read is named, never skipped quietly: it may be a withdrawal. So is one of the expected names that is gone,
 *  unless someone moved it to undone/. */
export function readChanges(dir: string, policy: Policy, expected: readonly string[] = []): Changes {
  const here = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : [], names = [...new Set([...here, ...expected.filter((f) => !existsSync(join(dir, 'undone', f)))])].sort();
  const unreadable: string[] = [], ignored: string[] = [], of = new Map<string, Change[]>(), found: Array<{ name: string; c: Change }> = [];
  for (const name of names) {
    try { found.push({ name, c: parseChange(readFileSync(assertPrivateTarget(join(dir, name), 'file'), 'utf8')) }); } catch { unreadable.push(name); }
  }
  found.sort((a, b) => Date.parse(b.c.at_utc) - Date.parse(a.c.at_utc) || (a.name < b.name ? 1 : -1));
  for (const { name, c } of found) {
    if (!policy.scopes.get(c.scope)?.producers.has(c.producer_id)) ignored.push(name);
    else if (c.scope === SCOPE && c.suite === SUITE) of.set(c.base, [...(of.get(c.base) ?? []), c]);
  }
  return { read: found.length, names, unreadable, ignored, of };
}

type Bytes = Pick<Results, 'evidence_digest' | 'traces'>;
/** A copy without its tool-call logs is still the same results. */
export const sameResults = (a: Bytes, b: Bytes): boolean => a.evidence_digest === b.evidence_digest && (a.traces === b.traces || a.traces === NO_LOGS || b.traces === NO_LOGS);
const names = (c: Change, r: Bytes): boolean => c.kind === 'current' && sameResults(c, r);

/** The record that decides for these results, or null when none is about them. A correction that names what was just withdrawn changed nothing, so the
 *  withdrawal stands. One made without the tool-call logs says nothing about them, so the last correction of the same results that had them does. */
export function rulingOn(changes: Changes, r: Results): Change | null {
  const own = new Set(r.trials), about = (changes.of.get(r.base) ?? []).filter((c) => c.run_id === r.run_id || c.trials.some((t) => own.has(t)));
  const c = about[0], before = c && about.find((x) => !names(x, c));
  if (!c) return null;
  if (before?.kind === 'withdrawn' && sameResults(before, c)) return before;
  return c.kind === 'current' && c.traces === NO_LOGS ? about.find((x) => names(x, c) && x.traces !== NO_LOGS) ?? c : c;
}
export function counts(changes: Changes, r: Results): boolean {
  const c = rulingOn(changes, r);
  return !c || names(c, r);
}

/** Corrections in force, oldest first, whose results are in none of these folders. missing: 'results', or 'logs' when only the tool-call logs are. */
export function awaited(changes: Changes, folders: readonly Results[]): Array<{ run_id: string; since: string; missing: 'results' | 'logs' }> {
  const out: Array<{ run_id: string; since: string; missing: 'results' | 'logs' }> = [];
  for (const [base, list] of changes.of) for (const c of list) {
    if (rulingOn(changes, c) !== c || c.kind !== 'current') continue;
    const here = folders.filter((f) => f.base === base && f.evidence_digest === c.evidence_digest);
    if (c.traces === NO_LOGS ? here.length : here.some((f) => f.traces === c.traces)) continue;
    out.push({ run_id: c.run_id, since: c.at_utc, missing: here.some((f) => f.traces === NO_LOGS) ? 'logs' : 'results' });
  }
  return out.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : a.run_id < b.run_id ? -1 : 1));
}
