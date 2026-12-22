#!/usr/bin/env bun
// The consumer: reads pending events, analyses each run once per generation and commits the discovery record. It runs in its own process,
// after the run has ended, with no provider key.
//
//   bun runner/discovery/worker.ts drain            work through what is pending
//   bun runner/discovery/worker.ts status           counts by state, failed jobs, quarantine
//   bun runner/discovery/worker.ts show [<run id>]  the discovery records
//   bun runner/discovery/worker.ts consumer on|off  the rollback switch; off keeps every pending event
//
// Exit codes: 0; 1 when a job failed for good or was refused, or show has no readable policy; 2 on a usage error.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ADAPTER_VERSION, CONTRACT_VERSION, SKILL_BYTES, SKILL_SHA256, findingIdOf, generationOf, sha256, type Coverage, type FindingContribution, type RunDiscoveryRecord } from './contract.ts';
import { analyze, type AnalystOutput } from './analyst.ts';
import { blindRun, isWithheld, readManifest, runDigests, safeToken, type BlindRun, type RunManifest } from './evidence.ts';
import { codeSha, consumerEnabled, setConsumer, sharedDir, stateDir } from './enqueue.ts';
import { loadPolicy, type Policy } from './policy.ts';
import { publishSnapshot } from './snapshot.ts';
import { DiscoveryStore, RESULTS_ELSEWHERE, RETENTION_ENDED, type Claim, type Job, type NewContribution } from './store.ts';

/** The canonical skill's bytes, checked against the pin: HARNESS_DISCOVERY_SKILL, or the copy a mounted drive holds. Never a copy
 *  from this repository, which has none. */
export function loadSkill(home = homedir()): { sha256: string } | null {
  const drives = join(home, '.capy', 'drive');
  const candidates = process.env.HARNESS_DISCOVERY_SKILL ? [process.env.HARNESS_DISCOVERY_SKILL] : existsSync(drives) ? readdirSync(drives).sort().map((d) => join(drives, d, 'skills', 'eval-feature-finding', 'SKILL.md')) : [];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    if (bytes.length === SKILL_BYTES && sha256(bytes) === SKILL_SHA256) return { sha256: SKILL_SHA256 };
  }
  return null;
}

export interface DrainOptions {
  store: DiscoveryStore;
  policy?: () => Policy;
  skill?: () => { sha256: string } | null;
  adapterVersion?: string;
  analyst?: (run: BlindRun) => AnalystOutput;
  enabled?: () => boolean;
  now?: () => number;
  code?: string;
  autonomous?: boolean;
}
export interface DrainResult { disabled: boolean; events: string[]; jobs: string[]; delivered: number }

export function drain(o: DrainOptions): DrainResult {
  const { store } = o, policyOf = o.policy ?? loadPolicy, now = o.now ?? Date.now;
  const result: DrainResult = { disabled: false, events: [], jobs: [], delivered: 0 };
  const enabled = o.enabled ?? (() => consumerEnabled(store.dir));
  if (!enabled()) return { ...result, disabled: true };
  const generation = generationOf(o.adapterVersion ?? ADAPTER_VERSION);
  store.applyAcl(policyOf());
  for (const id of store.pendingEvents()) result.events.push(store.accept(id, policyOf(), generation));
  const waiting = new Set<number>();
  for (let job = store.lease(); job && enabled(); job = store.lease()) {
    if (waiting.has(job.job_id)) { store.block(job, job.last_error ?? 'waiting'); break; }
    const outcome = work(job);
    result.jobs.push(outcome);
    if (store.job(job.job_id)!.state === 'queued' && !outcome.startsWith('error')) waiting.add(job.job_id);
  }
  const policy = policyOf();
  store.applyAcl(policy);
  for (const m of store.outbox()) if (m.state === 'pending' && enabled() && store.deliver(m.id, policy) === 'applied') result.delivered += 1;
  return result;

  function work(job: Job): string {
    const skill = (o.skill ?? loadSkill)();
    if (!skill) { store.block(job, 'canonical_skill_unavailable'); return 'canonical_skill_unavailable'; }
    try {
      const claim = store.claim(job.claim_key)!, dir = store.resultsDirOf(claim);
      const manifest = readManifest(dir), before = runDigests(dir);
      const gap = !manifest || !before ? RESULTS_ELSEWHERE
        : Date.parse(job.retention_expires_at) <= now() ? RETENTION_ENDED
        : before.evidence !== claim.evidence_digest ? 'the results changed after they were claimed, with no correction event'
        : isWithheld(manifest) ? 'sealed or private results stay with their custodian and were not opened'
        : null;
      const receipt = { code_sha: o.code ?? codeSha(), skill_sha256: skill.sha256, adapter_version: o.adapterVersion ?? ADAPTER_VERSION, autonomous: o.autonomous ?? false };
      const base = { contract_version: CONTRACT_VERSION, suite: claim.suite, scope: claim.scope, run_id: claim.run_id, authoritative_revision: claim.revision, analysis_generation: job.generation, skill_sha256: skill.sha256, adapter_version: receipt.adapter_version, verdict_digest_before: claim.verdict_digest, verdict_digest_after: claim.verdict_digest, verdict_unchanged: true } as const;
      if (gap) {
        const planned = manifest?.trials.length ?? 0;
        const coverage: Coverage = { eligible_trials: planned, inspected_traces: 0, missing_evidence: planned, status: 'no_evidence', stopped_or_censored: false };
        return store.commit(job, { outcome: 'unknown', verdict_after: null, contributions: [], seen: [], policy: policyOf(), receipt, record: { ...base, coverage, urgent_flags: [], findings: [], triage_items: [], evidence_gaps: [gap] } });
      }
      const run = blindRun(dir, manifest!, true);
      const out = (o.analyst ?? analyze)(run);
      const traced = out.channels.trace.measured, seen = out.channels.record.measured + traced > 0;
      const policy = policyOf();
      const contributions = out.proposals.map((p): NewContribution => ({ channel: p.channel, basis: p.basis, body: contributionOf(p, claim, manifest!, job.generation, policy, traced) }));
      const coverage: Coverage = {
        eligible_trials: run.planned, inspected_traces: traced, missing_evidence: run.planned - traced, stopped_or_censored: run.stopped,
        status: !seen ? 'no_evidence' : traced < run.planned || !out.channels.record.complete ? 'partial_unknown' : contributions.length ? 'complete' : 'true_zero',
      };
      const after = runDigests(dir)?.verdict ?? 'gone';
      const record: RunDiscoveryRecord = { ...base, coverage, urgent_flags: out.urgent_flags, findings: contributions.map((c) => c.body), triage_items: [], evidence_gaps: out.evidence_gaps };
      return store.commit(job, { outcome: seen ? 'completed' : 'unknown', verdict_after: after, contributions, seen: out.seen, record, policy, receipt });
    } catch (e) {
      // The class of the error only: a parser's message can quote the file it read.
      const name = e instanceof Error ? e.name : 'unknown error';
      store.fail(job, `analysis failed (${name})`);
      return `error: ${name}`;
    }
  }
}

function contributionOf(p: AnalystOutput['proposals'][number], claim: Claim, manifest: RunManifest, generation: string, policy: Policy, traced: number): FindingContribution {
  const { job, mechanism, boundary, channel, eligible, measured, basis: _b, ...text } = p;
  const id = { scope: claim.scope, normalized_job: job, mechanism, boundary: boundary.slice(0, 128) };
  const inspected = channel === 'trace' ? measured : 0;
  return {
    ...text, canonical_finding_id: findingIdOf(id), stable_id_components: id, scope: claim.scope, suite: claim.suite, run_id: claim.run_id, authoritative_revision: claim.revision, analysis_generation: generation,
    // Nothing here has been checked against today's harness versions, so no finding is called current.
    kind: 'opportunity', status: 'historical',
    affected_pins: [`preregistration:${safeToken(manifest.prereg_sha256 ?? 'none').slice(0, 12)}`],
    safe_source_pointers: [`${claim.run_id}/trials.jsonl@evidence:${claim.evidence_digest.slice(0, 16)}`],
    counts: { eligible_trials: eligible, inspected_traces: inspected, missing_evidence: eligible - inspected },
    observed: `${text.observed} Measured on ${measured} of ${eligible} trial records; ${traced ? `${traced} tool-call logs read in the run` : 'no tool-call log was available'}.`,
    red_green_regression: null, owner: 'harness-evals maintainers', audience_scopes: [...(policy.scopes.get(claim.scope)?.audiences ?? [])].sort(), sealed_redaction_checked: true,
  };
}

if (import.meta.main) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'consumer' && (arg === 'on' || arg === 'off')) { const shared = sharedDir(); setConsumer(arg === 'on', stateDir(), shared); console.log(`discovery consumer ${arg}${shared ? ' for every machine on this project drive and the nightly job' : ' on this machine only (no project drive)'}`); process.exit(0); }
  if (!['drain', 'status', 'show'].includes(cmd ?? '')) { console.error('usage: bun runner/discovery/worker.ts drain | status | show [<run id>] | consumer on|off'); process.exit(2); }
  if (cmd === 'show' && !loadPolicy().available) { console.error('discovery: no readable policy, so no record is shown; fix: HARNESS_DISCOVERY_POLICY'); process.exit(1); }
  const store = new DiscoveryStore(stateDir());
  if (cmd === 'drain') console.log(JSON.stringify(drain({ store, autonomous: process.argv.includes('--autonomous') })));
  if (cmd === 'drain' && process.env.HARNESS_DISCOVERY_SNAPSHOT) publishSnapshot(store, process.env.HARNESS_DISCOVERY_SNAPSHOT);
  if (cmd === 'show') for (const r of store.records()) { const body = JSON.parse(r.body) as RunDiscoveryRecord; if (!arg || body.run_id === arg) console.log(JSON.stringify(body, null, 2)); }
  const status = store.status();
  if (cmd !== 'show') console.log(JSON.stringify(status, null, 1));
  store.close();
  process.exit((status.failed as unknown[]).length ? 1 : 0);
}
