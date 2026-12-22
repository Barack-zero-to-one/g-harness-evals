// The common event and record contract of the eval-feature-finding skill, as this suite's runner adapter uses it. The skill and
// the contract have one canonical copy, kept with the skill; this file holds the pins (contract version, skill bytes and sha256),
// the field names and the key formats, and never the skill's text. tests/eval-feature-finding-runner.test.ts compares it with
// the canonical schema and reference engine on a machine that has them.
import { createHash } from 'node:crypto';

export const CONTRACT_VERSION = '1.0.0';
export const SKILL_VERSION = '1.0.0';
export const SKILL_BYTES = 7920;
export const SKILL_SHA256 = '23f4e1c51e078be8b76d191aeaad0394647f218e4080086e956b2e4a6a53c097';
export const ADAPTER_VERSION = 'harness-adapter-1.0.1';
export const SUITE: SuiteId = 'g-harness-evals';

export type SuiteId = 'g-harness-evals' | 'gbrain-evals' | 'gstack-evals';
export const SUITES: readonly SuiteId[] = ['g-harness-evals', 'gbrain-evals', 'gstack-evals'];
export type TriggerKind = 'durable_completion' | 'early_stop' | 'invalidation' | 'correction' | 'retrospective' | 'nightly_reconcile';
export const TRIGGER_KINDS: readonly TriggerKind[] = ['durable_completion', 'early_stop', 'invalidation', 'correction', 'retrospective', 'nightly_reconcile'];

export interface TriggerEnvelope {
  contract_version: typeof CONTRACT_VERSION;
  suite: SuiteId;
  scope: string;
  run_id: string;
  authoritative_revision: string;
  trigger_kind: TriggerKind;
  manifest_digest: string;
  evidence_digest: string;
  verdict_digest: string;
  producer_id: string;
  enqueued_at_utc: string;
  retention_expires_at_utc: string;
  is_discovery_output: false;
  explicit_invalidation_reason?: string | null;
}

export interface StableIdComponents { scope: string; normalized_job: string; mechanism: string; boundary: string }

export interface FindingContribution {
  canonical_finding_id: string;
  stable_id_components: StableIdComponents;
  scope: string;
  suite: SuiteId;
  run_id: string;
  authoritative_revision: string;
  analysis_generation: string;
  kind: 'urgent_harm' | 'defect' | 'opportunity';
  status: 'historical' | 'suspected' | 'confirmed_current' | 'fixed' | 'invalid' | 'unknown';
  affected_pins: string[];
  safe_source_pointers: string[];
  counts: { eligible_trials: number; inspected_traces: number; missing_evidence: number };
  expected: string;
  observed: string;
  alternatives: string[];
  proposed_change: string;
  falsifying_control: string;
  synthetic_disproof: string | null;
  red_green_regression: string | null;
  owner: string;
  next_decision: string;
  audience_scopes: string[];
  sealed_redaction_checked: true;
  uncertain_match?: boolean;
}

export interface Coverage {
  eligible_trials: number;
  inspected_traces: number;
  missing_evidence: number;
  status: 'complete' | 'partial_unknown' | 'no_evidence' | 'true_zero';
  stopped_or_censored: boolean;
}

export interface RunDiscoveryRecord {
  contract_version: typeof CONTRACT_VERSION;
  suite: SuiteId;
  scope: string;
  run_id: string;
  authoritative_revision: string;
  analysis_generation: string;
  skill_sha256: string;
  adapter_version: string;
  verdict_digest_before: string;
  verdict_digest_after: string;
  verdict_unchanged: true;
  coverage: Coverage;
  urgent_flags: Array<{ code: string; trials: number }>;
  findings: FindingContribution[];
  triage_items: Array<{ canonical_finding_id: string; reason: string }>;
  evidence_gaps: string[];
}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Keys sorted at every level, so equal values always have equal bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}

export const generationOf = (adapterVersion = ADAPTER_VERSION, skillSha = SKILL_SHA256): string => `${SKILL_VERSION}+${skillSha.slice(0, 12)}+${adapterVersion}`;

/** Which of two generations is newer: above 0 when a is, by the skill's version and then by the number the adapter's version ends in.
 *  0 when neither says (the same versions, or an adapter version with no number); the caller then goes by the order of the jobs. */
export function compareGenerations(a: string, b: string): number {
  const numbers = (g: string) => { const [skill, , ...adapter] = g.split('+'); return [skill ?? '', adapter.join('+')].map((v) => /(\d+(?:\.\d+)*)$/.exec(v)?.[1]?.split('.').map(Number) ?? null); };
  const x = numbers(a), y = numbers(b);
  for (let i = 0; i < x.length; i++) {
    const p = x[i], q = y[i];
    if (!p || !q) return 0;
    for (let k = 0; k < Math.max(p.length, q.length); k++) if ((p[k] ?? 0) !== (q[k] ?? 0)) return (p[k] ?? 0) - (q[k] ?? 0);
  }
  return 0;
}
export const claimKeyOf = (scope: string, suite: SuiteId, runId: string, revision: string): string => `${scope}::claim::${suite}::${runId}::${revision}`;
export const contributionKeyOf = (claimKey: string, generation: string, findingId: string): string => `${claimKey}::gen=${generation}::finding=${findingId}`;

const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
export function findingIdOf(c: StableIdComponents): string {
  const scope = norm(c.scope), job = norm(c.normalized_job);
  return `${scope}::eff::${job}::${sha256(`${scope}|job=${job}|mech=${norm(c.mechanism)}|bnd=${norm(c.boundary)}`).slice(0, 16)}`;
}

const SCOPE = /^[a-z0-9][a-z0-9._:-]{1,63}$/;
const RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const REVISION = /^[A-Za-z0-9._:-]{7,64}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const ENVELOPE_KEYS = new Set(['contract_version', 'suite', 'scope', 'run_id', 'authoritative_revision', 'trigger_kind', 'manifest_digest', 'evidence_digest', 'verdict_digest', 'producer_id', 'enqueued_at_utc', 'retention_expires_at_utc', 'is_discovery_output', 'explicit_invalidation_reason']);
const text = (v: unknown): v is string => typeof v === 'string';
const unsafePath = (s: string) => s.includes('..') || s.startsWith('/') || s.includes('\\') || s.includes('\0');

/** Why an envelope is refused, or null. Shape only: nothing it names is opened. An unknown key (a supplied path, say) is refused. */
export function envelopeProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'malformed_envelope';
  const e = value as Record<string, unknown>;
  if (Object.keys(e).some((k) => !ENVELOPE_KEYS.has(k))) return 'unknown_envelope_field';
  if (e.contract_version !== CONTRACT_VERSION) return 'unsupported_contract_version';
  if (e.is_discovery_output !== false) return 'recursive_discovery_output_forbidden';
  if (!SUITES.includes(e.suite as SuiteId)) return 'invalid_suite';
  if (!text(e.scope) || !SCOPE.test(e.scope)) return 'invalid_scope';
  if (!text(e.run_id) || !RUN_ID.test(e.run_id) || unsafePath(e.run_id)) return 'malformed_run_id';
  if (!text(e.authoritative_revision) || !REVISION.test(e.authoritative_revision) || unsafePath(e.authoritative_revision)) return 'malformed_revision';
  if (!TRIGGER_KINDS.includes(e.trigger_kind as TriggerKind)) return 'invalid_trigger_kind';
  if (![e.manifest_digest, e.evidence_digest, e.verdict_digest].every((d) => text(d) && HEX64.test(d))) return 'invalid_digest';
  if (!text(e.producer_id) || !e.producer_id || e.producer_id.length > 64) return 'invalid_producer';
  if (![e.enqueued_at_utc, e.retention_expires_at_utc].every((d) => text(d) && UTC.test(d))) return 'invalid_time';
  const reason = e.explicit_invalidation_reason;
  if (reason !== undefined && reason !== null && !text(reason)) return 'malformed_envelope';
  if (e.trigger_kind === 'invalidation' && !reason) return 'invalidation_without_reason';
  return null;
}

const SECRETS = [/sk-(?:ant|proj|live|or)-[A-Za-z0-9_-]{8,}/i, /BEGIN [A-Z ]*PRIVATE KEY/, /SEALED_ANSWER_TOKEN/i, /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/];

/** Why a contribution may not be stored, or null. deny: the policy's own patterns, for terms a public file must not list. */
export function contributionProblem(c: FindingContribution, claim: { scope: string; suite: SuiteId; run_id: string; revision: string }, audiences: ReadonlySet<string>, deny: readonly RegExp[] = []): string | null {
  if (c.scope !== claim.scope || c.stable_id_components.scope !== claim.scope || c.canonical_finding_id !== findingIdOf(c.stable_id_components)) return 'cross_scope_or_unstable_id';
  if (c.suite !== claim.suite || c.run_id !== claim.run_id || c.authoritative_revision !== claim.revision) return 'contribution_of_another_run';
  const body = JSON.stringify(c);
  if (c.sealed_redaction_checked !== true || [...SECRETS, ...deny].some((re) => re.test(body))) return 'sealed_or_secret_disclosure_blocked';
  if (!c.safe_source_pointers.length || c.safe_source_pointers.some(unsafePath)) return 'unsafe_source_pointer';
  if (!c.affected_pins.length || !c.expected || !c.observed || !c.proposed_change || !c.falsifying_control || !c.owner || !c.next_decision) return 'incomplete_contribution';
  if (c.kind === 'opportunity' && !c.synthetic_disproof?.trim()) return 'opportunity_missing_synthetic_disproof';
  if (c.kind === 'defect' && !c.red_green_regression?.trim()) return 'defect_missing_red_green_regression';
  if (!c.audience_scopes.length || c.audience_scopes.some((a) => !audiences.has(a))) return 'unauthorized_audience_scope';
  return null;
}
