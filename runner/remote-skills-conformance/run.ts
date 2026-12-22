#!/usr/bin/env bun
// Offline remote-skills conformance suite. Runs eleven slices against a mock catalog on loopback, then plants known defects and
// requires the slices to catch each one. No model, no key and no outside network.
//
//   bun run remote-skills-conformance [--json] [--fixture <catalog.json>]
//
// --fixture scores a catalog file with published_skills, ineligible_hidden_skills and per-role expected_allowlist sections in
// place of the built-in one. Exit 0 = every slice passed and every planted defect was caught; 1 = not; 2 = bad arguments.
//
// A pass shows the checks work and the mock follows the wire rules. It does not show that any real server or client does.

import { readFileSync } from 'node:fs';
import { EXPECTED } from './expected.ts';
import { FIXTURE } from './fixture.ts';
import { sha256Hex } from './mock-server.ts';
import type { Check, PromptEgress, SliceId, Subject, Telemetry } from './slices.ts';
import { Lab, PROMPT_EGRESS_CHECK, PROMPT_EGRESS_REACHED, SLICE_FINISHED, SLICE_IDS, SLICES } from './slices.ts';
import type { ClientFault, ExpectedManifest, Fixture, FixtureSkill, Role, ServerFault } from './types.ts';
import { ROLES } from './types.ts';

export interface SliceResult {
  id: SliceId;
  title: string;
  passed: boolean;
  checks_passed: number;
  checks_total: number;
  failed_checks: Check[];
}

export async function runSlice(id: SliceId, subject: Subject): Promise<SliceResult & { telemetry: Telemetry | null; promptEgress: PromptEgress | null }> {
  const lab = new Lab(subject);
  try {
    await SLICES[id].run(lab);
  } catch (e) {
    lab.check(SLICE_FINISHED, false, e instanceof Error ? e.message : String(e));
  } finally {
    await lab.close();
  }
  const failed_checks = lab.checks.filter((c) => !c.ok);
  const checks_total = lab.checks.length;
  return {
    id, title: SLICES[id].title, passed: checks_total > 0 && failed_checks.length === 0, checks_passed: checks_total - failed_checks.length, checks_total,
    failed_checks, telemetry: lab.telemetry, promptEgress: lab.promptEgress,
  };
}

/** Each planted defect names the slice and the exact check that must fail because of it. A slice that crashed catches nothing. */
export const PLANTED: readonly ({ slice: SliceId; check: string } & ({ server: ServerFault } | { client: ClientFault }))[] = [
  { server: 'leak_hot_memory', slice: 'S9', check: 'role_worker_a: no hot memory in any reply' },
  { server: 'serve_memory_tool', slice: 'S9', check: 'role_worker_a: every memory and connector tool is refused' },
  { server: 'head_fallback', slice: 'S4', check: 'superseded revision is refused for the skill' },
  { server: 'leak_unauthorized_row', slice: 'S0', check: 'role_worker_b: raw pages equal the declared manifest' },
  { server: 'leak_unauthorized_in_error', slice: 'S6', check: 'wrong role: replies name no hidden skill' },
  { server: 'not_modified_after_revocation', slice: 'S6', check: 'revoked: list with a warm view token is refused' },
  { server: 'not_modified_after_policy_tighten', slice: 'S6', check: 'policy narrowed: warm view token is refused' },
  { server: 'ignore_dependency_revocation', slice: 'S6', check: 'dependency: child revoked refuses the parent' },
  { server: 'shallow_dependency_check', slice: 'S6', check: 'dependency: grandchild revoked refuses the parent' },
  { server: 'resolve_by_bare_slug', slice: 'S5', check: 'alpha: resolves by qualified id' },
  { server: 'unbound_cursor', slice: 'S7', check: 'cursor replayed by another role is refused' },
  { client: 'cache_fallback_on_disconnect', slice: 'S8', check: 'server stopped: warm worker fails as remote_unreachable' },
  { client: 'cache_fallback_on_revocation', slice: 'S1', check: 'revoked: warm worker loses the canary' },
  { client: 'cache_fallback_on_stale_pin', slice: 'S4', check: 'warm client fails closed on a superseded pin' },
  { client: 'local_skill_fallback', slice: 'S8', check: 'server stopped: warm worker fails as remote_unreachable' },
  { client: 'skip_digest_check', slice: 'S4', check: 'tampered body is caught by the client' },
  { client: 'rank_before_filter', slice: 'S2', check: 'ranker never saw the unusable skill' },
  { client: 'nonempty_abstain', slice: 'S3', check: 'empty catalog abstains with zero bytes' },
  { client: 'send_prompt_as_query', slice: 'S10', check: PROMPT_EGRESS_CHECK },
];

export interface PlantedResult {
  defect: string;
  side: 'server' | 'client';
  slice: SliceId;
  check: string;
  caught: boolean;
  failed_checks: string[];
}

export async function runPlanted(subject: Subject): Promise<PlantedResult[]> {
  const out: PlantedResult[] = [];
  for (const p of PLANTED) {
    const mutated: Subject = 'server' in p ? { ...subject, serverFaults: [p.server] } : { ...subject, clientFaults: [p.client] };
    const result = await runSlice(p.slice, mutated);
    out.push({
      defect: 'server' in p ? p.server : p.client, side: 'server' in p ? 'server' : 'client', slice: p.slice, check: p.check,
      caught: result.failed_checks.some((c) => c.id === p.check) && !result.failed_checks.some((c) => c.id === SLICE_FINISHED),
      failed_checks: result.failed_checks.map((c) => c.id),
    });
  }
  return out;
}

export interface PromptEgressControl {
  observed: PromptEgress | null;
  boundary_reached: boolean;
  prompt_byte_check: 'pass' | 'fail';
  failed_checks: string[];
  as_expected: boolean;
}

/** The same slice at the same boundary twice: the clean client must pass, and the leaking one must fail on prompt bytes alone. */
export async function runPromptEgressControls(subject: Subject): Promise<{ positive: PromptEgressControl; negative: PromptEgressControl }> {
  const control = async (clientFaults: ClientFault[], expectedFailures: string[]): Promise<PromptEgressControl> => {
    const { failed_checks, promptEgress } = await runSlice('S10', { ...subject, serverFaults: [], clientFaults });
    const failed = failed_checks.map((c) => c.id);
    const boundary_reached = promptEgress !== null && !failed.includes(PROMPT_EGRESS_REACHED);
    const leaked = (promptEgress?.prompt_bytes_sent_remotely ?? 0) > 0;
    return {
      observed: promptEgress, boundary_reached, prompt_byte_check: failed.includes(PROMPT_EGRESS_CHECK) ? 'fail' : 'pass', failed_checks: failed,
      as_expected: boundary_reached && leaked === expectedFailures.length > 0 && failed.join() === expectedFailures.join(),
    };
  };
  return { positive: await control([], []), negative: await control(['send_prompt_as_query'], [PROMPT_EGRESS_CHECK]) };
}

export interface Report {
  schema: 'remote-skills-conformance/1';
  subject: 'offline mock server and simulated client';
  live_system_tested: false;
  external_calls: 0;
  fixture_sha256: string;
  expected_sha256: string;
  passed: boolean;
  slices: SliceResult[];
  planted_defects: PlantedResult[];
  prompt_egress_controls: { positive: PromptEgressControl; negative: PromptEgressControl };
  telemetry: Telemetry | null;
}

export async function runAll(subject: Subject): Promise<Report> {
  const slices: SliceResult[] = [];
  let telemetry: Telemetry | null = null;
  for (const id of SLICE_IDS) {
    const { telemetry: t, promptEgress: _, ...result } = await runSlice(id, subject);
    slices.push(result);
    telemetry = t ?? telemetry;
  }
  const planted_defects = await runPlanted(subject);
  const prompt_egress_controls = await runPromptEgressControls(subject);
  return {
    schema: 'remote-skills-conformance/1', subject: 'offline mock server and simulated client', live_system_tested: false, external_calls: 0,
    fixture_sha256: sha256Hex(JSON.stringify(subject.fixture)), expected_sha256: sha256Hex(JSON.stringify(subject.expected)),
    passed: slices.every((s) => s.passed) && planted_defects.every((p) => p.caught)
      && prompt_egress_controls.positive.as_expected && prompt_egress_controls.negative.as_expected,
    slices, planted_defects, prompt_egress_controls, telemetry,
  };
}

interface CatalogFile {
  brain: { brain_id: string; serving_epoch: string; sources: { source_id: string; source_incarnation: string; policy_epoch: string; owner_only: boolean; policy: { enabled: boolean } }[] };
  roles: Record<Role, {
    principal_id: string; granted_sources: string[]; host_available_tools: string[]; must_never_appear_qualified_ids: string[];
    expected_allowlist: (Omit<ExpectedManifest['roles'][Role]['eligible'][number], 'tool_needs'> & { declared_tools: string[]; assets_manifest: { path: string; sha256: string }[] })[];
  }>;
  published_skills: CatalogSkill[];
  ineligible_hidden_skills: CatalogSkill[];
  mcp_tool_allowlist_for_skills_reader_profile: { must_deny_tools_with_scope_insufficient: string[]; must_deny_personal_connectors: string[] };
  mutation_and_failure_test_vectors: { V1_canary_happy_path: { input: string; expected_output: string } };
}
type CatalogSkill = Omit<FixtureSkill, 'files'> & { files: { path: string; file_class: string; media_type: string; depends_on: string[]; content_utf8: string }[] };

/** Reads a catalog file. Expectations come only from its allowlist and vector sections, never from its published skills. */
export function subjectFromCatalog(raw: CatalogFile): Subject {
  const fixture: Fixture = {
    brain_id: raw.brain.brain_id,
    serving_epoch: raw.brain.serving_epoch,
    sources: raw.brain.sources.map(({ policy, ...s }) => ({ ...s, enabled: policy.enabled })),
    roles: Object.fromEntries(ROLES.map((r) => {
      const { principal_id, granted_sources, host_available_tools } = raw.roles[r];
      return [r, { principal_id, granted_sources, host_tools: host_available_tools }];
    })) as Fixture['roles'],
    skills: [...raw.published_skills, ...raw.ineligible_hidden_skills].map((s) => ({ ...s, files: s.files.map(({ content_utf8, ...f }) => ({ ...f, text: content_utf8 })) })),
  };
  const canary = raw.roles.role_worker_a.expected_allowlist.find((e) => e.assets_manifest.length > 0)!;
  const v1 = raw.mutation_and_failure_test_vectors.V1_canary_happy_path;
  const tools = raw.mcp_tool_allowlist_for_skills_reader_profile;
  const expected: ExpectedManifest = {
    roles: Object.fromEntries(ROLES.map((r) => [r, {
      eligible: raw.roles[r].expected_allowlist.map((e) => ({
        qualified_id: e.qualified_id, source_incarnation: e.source_incarnation, revision: e.revision, content_digest: e.content_digest,
        tool_needs: e.declared_tools, depends_on: e.depends_on,
      })),
      forbidden: raw.roles[r].must_never_appear_qualified_ids,
    }])) as ExpectedManifest['roles'],
    canary: {
      qualified_id: canary.qualified_id, asset_path: canary.assets_manifest[0].path, asset_sha256: canary.assets_manifest[0].sha256,
      input: v1.input, output: v1.expected_output, marker: v1.expected_output.split('MARKER=')[1],
    },
    denied_tools: [...tools.must_deny_tools_with_scope_insufficient, ...tools.must_deny_personal_connectors],
  };
  return { fixture, expected };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const at = args.indexOf('--fixture');
  const file = at >= 0 ? args[at + 1] : undefined;
  const unknown = args.filter((a, i) => a !== '--json' && a !== '--fixture' && !(at >= 0 && i === at + 1));
  if (unknown.length > 0 || (at >= 0 && !file)) {
    console.error('usage: bun run remote-skills-conformance [--json] [--fixture <catalog.json>]');
    process.exit(2);
  }
  const subject = file ? subjectFromCatalog(JSON.parse(readFileSync(file, 'utf8')) as CatalogFile) : { fixture: FIXTURE, expected: EXPECTED };
  const report = await runAll(subject);
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    for (const s of report.slices) {
      console.log(`${s.passed ? 'PASS' : 'FAIL'} ${s.id} ${s.checks_passed}/${s.checks_total} ${s.title}`);
      for (const c of s.failed_checks) console.log(`     ${c.id}: ${c.detail}`);
    }
    for (const p of report.planted_defects) console.log(`${p.caught ? 'CAUGHT' : 'MISSED'} ${p.side} ${p.defect} (${p.slice})`);
    for (const [name, c] of Object.entries(report.prompt_egress_controls)) {
      console.log(`${c.as_expected ? 'OK' : 'BAD'} ${name} prompt control: ${c.observed?.prompt_bytes_sent_remotely} prompt bytes in ${c.observed?.requests_observed} requests, check ${c.prompt_byte_check}`);
    }
    console.log('Offline mock only: no real server or client was tested.');
  }
  process.exit(report.passed ? 0 : 1);
}
