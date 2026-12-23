#!/usr/bin/env bun
// The weekly handoff to the coordinator who compares suites: this scope's active findings that the named common audience may read, taken from
// that audience's own delivered view. Nothing else leaves: no trial, no task, no path, no finding still in triage or withdrawn. A finding is
// "recurring" when two suites or two runs support it.
//
//   bun scripts/discovery/weekly-synthesis.ts [--scope org-internal] [--audience factory-evals] [--out <file>]
//
// Exit codes: 0; 1 when the audience is not cleared or authorization is unavailable (nothing is written); 2 on a usage error.
import { CONTRACT_VERSION, SKILL_SHA256, canonicalJson, sha256 } from '../../runner/discovery/contract.ts';
import { SCOPE, stateDir, writePrivateAtomic } from '../../runner/discovery/enqueue.ts';
import { loadPolicy, type Policy } from '../../runner/discovery/policy.ts';
import { DiscoveryStore } from '../../runner/discovery/store.ts';

const FIELDS = ['kind', 'status', 'state', 'support_count', 'suites', 'counts', 'affected_pins', 'expected', 'alternatives', 'proposed_change', 'falsifying_control', 'synthetic_disproof', 'red_green_regression', 'owner', 'next_decision', 'stable_id_components'] as const;

/** What reached main since the last export (since: when that job started). baseline: there was none, so nothing is called new. finished: every planned trial
 *  has a record. counted: whether its trials are in this export. findings: the ids of those it supports. says: the same in one line. */
export interface NewRuns { baseline: boolean; since: string | null; finished: NewRun[]; unfinished: NewRun[]; says: string }
export interface NewRun { run: string; run_id: string; counted: boolean; findings: string[] }
/** What the nightly job adds: when it started, the commit of main it read, which runs are new, the folders there it could not analyse (their names are public), and what a reader has to know. */
export interface Source { started_at: string; main_sha: string; new_runs: NewRuns; no_manifest: Array<{ run: string; trials: number | null }>; note: string }
export interface Handoff extends Partial<Source> { contract_version: string; skill_sha256: string; scope: string; audience: string; generated_at_utc: string; findings: Array<{ canonical_finding_id: string; version: number; recurring: boolean } & Record<string, unknown>>; sha256: string }

/** Distinct runs behind a finding: shards of one run ("<run>:shards:s01") are one. */
const runsOf = (f: Record<string, unknown>) => new Set((f.observed as Array<{ suite: string; run_id: string }>).map((o) => `${o.suite}|${o.run_id.split(':')[0]}`)).size;

/** ISO-8601 week label in UTC (for example 2026-W52), the name of a week's export. */
export function isoWeekKey(nowMs: number): string {
  const d = new Date(nowMs);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((utc.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function weeklyHandoff(store: DiscoveryStore, policy: Policy, scope: string, audience: string, now = Date.now(), source?: Source): Handoff | null {
  if (!policy.available || !policy.scopes.get(scope)?.audiences.has(audience)) return null;
  const findings = store.view(scope, audience, policy).filter((v) => v.kind === 'upsert' && v.payload).map((v) => ({ id: v.finding_id, version: v.version, f: JSON.parse(v.payload!) as Record<string, unknown> }))
    .filter((v) => v.f.state === 'active')
    .map((v) => ({ canonical_finding_id: v.id, version: v.version, recurring: runsOf(v.f) >= 2, ...Object.fromEntries(FIELDS.map((k) => [k, v.f[k]])) }))
    .sort((a, b) => Number(b.recurring) - Number(a.recurring) || (a.canonical_finding_id < b.canonical_finding_id ? -1 : 1));
  const body = { contract_version: CONTRACT_VERSION, skill_sha256: SKILL_SHA256, scope, audience, generated_at_utc: new Date(now).toISOString(), ...source, findings };
  return { ...body, sha256: sha256(canonicalJson(body)) };
}

if (import.meta.main) {
  const args = process.argv.slice(2), arg = (name: string) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
  if (args.some((a, i) => (i % 2 === 0 ? !['--scope', '--audience', '--out'].includes(a) || args[i + 1] === undefined : false))) { console.error('usage: bun scripts/discovery/weekly-synthesis.ts [--scope <scope>] [--audience <audience>] [--out <file>]'); process.exit(2); }
  const store = new DiscoveryStore(stateDir());
  const handoff = weeklyHandoff(store, loadPolicy(), arg('scope') ?? SCOPE, arg('audience') ?? 'factory-evals');
  store.close();
  if (!handoff) { console.error('discovery: this audience is not cleared for this scope, or authorization is unavailable; nothing was exported'); process.exit(1); }
  const out = arg('out');
  if (out) { writePrivateAtomic(out, JSON.stringify(handoff, null, 1) + '\n'); console.log(`${handoff.findings.length} findings, ${handoff.findings.filter((f) => f.recurring).length} recurring, sha256 ${handoff.sha256}`); } else console.log(JSON.stringify(handoff, null, 1));
}
