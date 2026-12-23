#!/usr/bin/env bun
// Frontier Harbor path, Harbor results into harness-evals trial records, so merge-shards.ts, summarize-run.ts
// and the receipts see a frontier shard like any other.
//
//   bun scripts/frontier-harbor/to-trials.ts attest  --prereg <prereg.json> --out <shard results dir> [--uncounted <reason>]
//   bun scripts/frontier-harbor/to-trials.ts attest  --canary-spec <spec.json> --out <shard results dir>
//   bun scripts/frontier-harbor/to-trials.ts convert --prereg <prereg.json> --out <shard results dir> --shard <name>
//       [--lease-run-id <shard lease id> [--stage <name>]] [--gemini-cli-route native|openrouter-fallback]
//   bun scripts/frontier-harbor/to-trials.ts journal --prereg <prereg.json> --out <shard results dir> --shard <name>
//       [--lease-run-id <shard lease id>] [--every <seconds>]
//   bun scripts/frontier-harbor/to-trials.ts recover --mirror <replicate-to>/<shard> --out <new dir>
//   bun scripts/frontier-harbor/to-trials.ts scan-verifier --out <list.json> [--previous <list.json> --rerun-out <list.json>]
//       <shard results dir> [<shard results dir> ...]
//
// scan-verifier applies the verifier_unavailable signature to records already written (their stored
// trials/<cell>/<task>/a<n>/harbor/verifier/test-stdout.txt, or for a record recover rebuilt with paths {} the shard's
// run/jobs/<harbor_job>/<harbor_trial>/verifier/test-stdout.txt, trial-dir.ts) and writes { rule, trial_ids, by_cell, retried_and_graded,
// rerun_hits }: the first-run trials the signature excludes, their count per cell, the trials whose download failed but
// whose tests then ran (they stay graded), and the rerun records that hit it again (never rerun a second time). With
// --previous (an earlier list) it adds new_trial_ids and previous_not_found, and --rerun-out gets { trial_ids } of the new
// ones only, the plan.ts --rerun list. It reads the records and never rewrites them. It prints counts only.
//
// --lease-run-id is the shard's main-stage lease (<run_id>:<shard>); a trial's meter id and the summary's ledger row use
// the lease of the trial's stage and of --stage, <run_id>:<shard>:<stage> (vm-run.sh opens one lease per stage).
//
// attest runs before the first trial: runner/prereg/prereg.ts attestPreregistration (committed, unchanged, on origin),
// written to <out>/attestation.json; with --uncounted it records the reason instead. --canary-spec (vm-run.sh
// --canary-spec) writes an uncounted attestation carrying the spec's and its inputs' sha256, after
// scripts/canary/gstack/spec.ts check rendered the spec again from those inputs and found it byte-identical. convert refuses a shard with no
// attestation, or one dated after the first slot bind, unless the attestation says uncounted.
// convert reads <out>/run/ (vm-run.sh's run root: jobs/ from Harbor, binds.jsonl from broker.ts) and the metering
// proxy's <out>/proxy-usage.ndjson, and writes:
//   manifest.json    the whole run's plan (every cell's trial ids), identical on every shard, for merge-shards.ts
//   trials.jsonl     one record per Harbor trial of this shard's cells (runner/contracts.ts TrialRecord plus a
//                    frontier block); a trial Harbor started and never finished is an infra_error record; a trial
//                    Harbor never started has no record; usage.usd is every dollar the proxy charged the trial's
//                    key and usage.usd_reserved the part it charged at a full reservation because the request carried
//                    no usage, which analyze.ts keeps out of cost per solve
//   trials/<cell>/<task>/a<n>/harbor/  a copy of the Harbor trial directory
//   run-summary.json the attestation, counts per cell and infra class, and the spend (our ledger is authoritative)
// When the preregistration has a gemini-cli cell, manifest.json and run-summary.json also record gemini_cli_route, the
// route vm-run.sh ran Gemini CLI on (--gemini-cli-route, native by default), and convert refuses a shard whose google
// usage lines disagree with it: under native none may carry upstream "openrouter", under openrouter-fallback every one must.
// Each Harbor trial is tied to its cell, attempt and meter key by its own config.json (the agent kwargs plan.ts wrote)
// and broker.ts's bind line (meter key = the Harbor trial name). The frontier block holds:
//   efforts_requested  { <model>: <level> } from the trial's harness_settings.json (what the harness was set to ask for)
//   efforts_sent       { <model>: { <field>: { <value>: <requests> } } } from the proxy usage lines of the trial: every
//                      effort field the proxy recorded (thinking_type, thinking_level, reasoning_effort, and any other *effort* field)
//   efforts_agent_loop { requests, matching, sent: { <setting>: <requests> } } over the trial's agent-loop requests, read
//                      from its captured bodies (<trial>/proxy-capture/proxy-requests.ndjson): a request on the cell model
//                      that declares at least one tool (every cell-model request when none does). Housekeeping (a title or summary call declares no tools, or goes
//                      to a housekeeping model) is left out. A request matches when it sent the preregistered effort the
//                      way its provider takes it: output_config.effort on Anthropic, thinkingConfig.thinkingLevel (in any
//                      case) on Google's Gemini API, reasoning effort elsewhere.
//   effort_flag        null (every agent-loop request matched), "mismatch", or "unchecked" (no capture file)
//   unmetered_requests only when above 0: captured requests of the trial with no usage line yet (the proxy captures a body
//                      before it forwards it and logs the usage line after the stream ends, so the harness can finish first)
//   reasoning_replay   OpenRouter, xAI and Gemini API cells only: { requests, replaying, with_reasoning, fields } over the agent-loop requests
//                      of the capture: how many replay an earlier assistant tool-call turn, how many of those carry its
//                      reasoning (DeepSeek thinking mode refuses a replay without it), and which reasoning field each
//                      replayed turn carried (reasoning, reasoning_content, reasoning_details; on a Responses body, as Muse
//                      Code and every xAI cell send, encrypted_content on the reasoning item before each function call; on a
//                      Gemini body, thoughtSignature on the first functionCall part of each earlier model turn, the part Google
//                      requires it on, since amendment 2 of frontier-shootout-2026-11); null with no capture file
//   infra_class        null, or the first that applies: unfinished, lease_refused (a 402 from the lease), served_elsewhere
//                      (an OpenRouter answer the proxy marked served_elsewhere, HE-PROXY-009: another provider than the
//                      pinned endpoint answered, so the cell's model did not run where it was preregistered),
//                      unknown_model (Codex didn't know the cell's model and would run, or ran, on fallback settings,
//                      HE-FRONTIER-019),
//                      openrouter_limit (OpenRouter refused a request for a spend limit, HE-PROXY-014: no model ran),
//                      gstack_install_failed (a gstack arm's setup-time check did not pass: agents.py recorded
//                      install_checks.gstack with no files_checked, or on the none arm with no found list, or Harbor's
//                      skill copy check in agent/gstack-skills-copy.txt found a SKILL.md missing; HE-FRONTIER-009),
//                      gstack_contaminated (the none arm's container held gstack: install_checks.gstack.found is not
//                      empty; HE-FRONTIER-009, excluded pairwise and reported), effort_mismatch
//                      (an agent-loop request did not send the preregistered effort: the run's settings did not reach the
//                      harness, so the trial is an infra_error, excluded pairwise and counted, even when it also timed out
//                      or met a 429), gstack_exposure_mismatch (a gstack cell's first agent-loop request did not list
//                      exactly its lock's skills, HE-FRONTIER-010, counted and excluded the same way), verifier_unavailable
//                      (after gstack_exposure_mismatch: the verifier's test-stdout.txt has no pytest summary line and
//                      shows a failed download from github.com, so the reward grades nothing; an infra_error with grade
//                      n/a, excluded pairwise; amendment 4 of frontier-harness-2026-11, widened from uv's own download by
//                      amendment 6), agent_timeout, rate_limited (an upstream 429: an infra_error when the harness then
//                      stopped with an error, else scored as it ended), setup_failed (no slot bound), no_model_response (no
//                      forwarded answer).
//                      The preregistration says how each class is counted and excluded.
//   stage              the plan.ts stage the trial ran under (its Harbor job is <cell>__a<n>__<stage>), or null
//   rerun              <n> when the stage is rerun<n> or rerun<n>-a<m> (vm-run.sh --rerun: the trial's id is unchanged), else null
// On a run with a gstack_delivery block (plan.ts, gstack installed from the offline bundle) every record also
// carries frontier.gstack_delivery { arm, served_models, served_model_missing, workspace_git, web_tools_offered, health,
// gstack_found }:
//   served_models      { <served model>: <lines> } over the forwarded 2xx lines for the cell's own model (the model the
//                      proxy's served_model says answered); served_model_missing counts those lines with none recorded
//   workspace_git      { error, agent_check_ok, git_provided, sha } from agent/git-setup.json (egress.py), null with none
//   web_tools_offered  the web tools in the trial's captured tool lists (web-tools-check.ts webReason), null with no capture
//   health             the delivery record's health checks, each name and ok; gstack_found the clean-arm probe's paths
// and infra_class adds, in this order after openrouter_limit: model_mismatch (an OpenAI cell's forwarded 2xx line for its
// model whose served_model is neither that model nor <model>-<YYYY-MM-DD>, so another model answered), workspace_git
// (HE-FRONTIER-016: git-setup.json records an error, the agent's own check failed, or that code is in the Harbor
// exception or the trial's logs), then gstack_install_failed and gstack_contaminated also from the delivery's own codes
// (an HE-DELIVERY line in the exception or logs; on the none arm, gstack_contaminated needs the delivery record's found
// paths or HE-DELIVERY-006's "found gstack in the task container" line, and any other delivery line there, such as the
// gstack probe itself failing, is setup_failed with that line as the error), and
// after gstack_contaminated web_tool_offered (a web tool in the captured tool lists). Each is an infra_error, excluded
// pairwise, with its line as the error.
// A trial of a cell with a skill ablation "gstack" block ({ arm, spec, lock, spec_sha256 }; a release arm adds nothing) also gets a top-level "gstack" field from
// gstack-exposure.ts measureGstack: the arm, its lock and spec_sha256, the expected and listed skills, exposure, the
// removed skills seen, opens and section reads per skill, listing bytes and opened-body tokens.
//   attest keeps the first attestation.json of a results directory when a later stage attests the same preregistration at
//   the same commit (each later one is appended to attestations.jsonl), so convert's attestation-before-first-bind check
//   holds for every stage; another preregistration or commit is refused.
// journal appends to <out>/trials.journal.jsonl one row per finished Harbor trial (result.json written) that has no row yet
// and no record in <out>/trials.jsonl: { journaled_at, meter_total_usd (the usage log's total so far), record (what convert
// would write for it, its effort check read from the capture while the capture is on this machine) }. A trial whose record
// has unmetered_requests waits for a later pass: a row is written once, so it is written only when the usage log holds a
// line for every captured request, or, flagged, once the trial finished longer ago than the proxy's upstream deadline
// (a line that never comes); convert records it flagged too. A trial whose capture hit the proxy's size cap stops counting
// requests there, so it always waits until that deadline has passed. With --every it
// repeats every that many seconds until killed, logging a failed pass and going on; vm-run.sh runs it so while Harbor runs.
// The journal sits outside run/, so the mid-run mirror (run-shard.sh --replicate-to, which leaves out run/ and every
// proxy-capture/ of a frontier-harbor shard) carries every trial that finished before the copy.
// recover rebuilds trial records from such a mirror alone, after the VM and its controller are both gone: one per
// journaled trial the mirror's trials.jsonl does not hold, labelled frontier.recovered { from: "mirror", journaled_at },
// with no trial directory (paths {}). It writes <out>/trials.jsonl and <out>/recovery.json (counts, and the usage log's
// spend against the recovered records' spend: the rest belongs to trials that never finished or finished after the
// copy), and refuses an --out that already holds a trials.jsonl. Keep recovery.json beside the recovered trials.jsonl and pass the latter as --done to the shard's
// rerun so those trials do not run again and their spend counts against its lease.
// It prints counts only.
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { PredicateResult, Termination, TrialRecord, TrialUsage } from '../../runner/contracts.ts';
import { round4, type EvalAxesSummary, type MultiChannelReward } from '../../runner/eval-axes.ts';
import { buildTrialInfra, observedOom } from '../../runner/infra.ts';
import { RunnerError } from '../../runner/errors.ts';
import { ledgerStatus } from '../../runner/ledger/budget-ledger.ts';
import { UPSTREAM_DEADLINE_MS } from '../../runner/proxy/metering-proxy.ts';
import { attestPreregistration, type Attestation } from '../../runner/prereg/prereg.ts';
import { loadPin } from './materialize.ts';
import { isAblationArm, loadPlan, planTrials, TB21_SOURCE, type Plan } from './plan.ts';
import { readBinds, type BindLine } from './broker.ts';
import { effortCounts, effortFields } from '../../runner/proxy/effort.ts';
import { CAPTURE_FILE } from '../../runner/proxy/capture.ts';
import { agentLoopRequests, exposureError, GSTACK_HOSTS, loadLocks, measureGstack, readCapture, readCaptureFile, type GstackCell, type GstackTrial } from './gstack-exposure.ts';
import { checkSpec } from '../canary/gstack/spec.ts';
import { isProxySafetyStop } from './refusals.ts';
import { trialDir } from './trial-dir.ts';
import { recoverySpend, type RecoveryScope } from './recovery.ts';
import { capturedTools, webReason } from './web-tools-check.ts';

const CODE = 'HE-FRONTIER-006';
const REPO = resolve(import.meta.dir, '..', '..');
const fail = (m: string): never => { throw new RunnerError(CODE, m); };
const jsonl = <T>(path: string): T[] => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as T) : []);
const readJson = <T>(path: string): T | null => { try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; } };
const AGENT_FILE_LIMIT = 32 * 1024 * 1024;
const readRegular = (path: string, limit = AGENT_FILE_LIMIT): string | null => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > limit) return null;
  return readFileSync(path, 'utf8');
};
const readRegularJson = <T>(path: string, limit = AGENT_FILE_LIMIT): T | null => {
  const raw = readRegular(path, limit);
  if (raw === null) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
};

export const INFRA_CLASSES = ['unfinished', 'lease_refused', 'container_oom', 'unknown_model', 'agent_timeout', 'rate_limited', 'setup_failed', 'no_model_response', 'effort_mismatch', 'verifier_unavailable', 'served_elsewhere', 'openrouter_limit', 'model_mismatch', 'gstack_exposure_mismatch', 'gstack_install_failed', 'gstack_contaminated', 'workspace_git', 'web_tool_offered'] as const;
export type InfraClass = (typeof INFRA_CLASSES)[number];

export interface HarborTrial { name: string; dir: string; task: string; cell: string | null; attempt: number | null; model: string; started_at: string | null; finished_at: string | null; finished: boolean; reward: number | null; exception: string | null; exception_text?: string; verifier_unavailable?: boolean }

/** A pytest summary line ("==== 3 passed, 1 failed in 4.31s ====" or "==== no tests ran in 0.01s ===="): the test runner ran. */
export const PYTEST_SUMMARY = /^=+ (?:.*\b\d+ (?:passed|failed|errors?|skipped|xfailed|xpassed|deselected)\b|no tests ran\b).*=+\s*$/m;
/** A failed download from github.com, as uv reports it ("failed to download https://github.com/astral-sh/uv/..." or
 *  "Failed to download https://github.com/astral-sh/python-build-standalone/..."). */
export const GITHUB_DOWNLOAD_FAILED = /failed to download https:\/\/github\.com\//i;
/** The verifier_unavailable signature (amendment 6, widening amendment 4's uv-only form): the verifier output has no pytest
 *  summary line and shows a failed download from github.com, so the reward it wrote grades nothing. */
export const verifierUnavailable = (testStdout: string) => !PYTEST_SUMMARY.test(testStdout) && GITHUB_DOWNLOAD_FAILED.test(testStdout);
const verifierStdout = (trialDir: string) => { const p = join(trialDir, 'verifier', 'test-stdout.txt'); return existsSync(p) ? readFileSync(p, 'utf8') : null; };

/** Every trial directory under a Harbor jobs directory (<jobs>/<job>/<trial>/config.json), finished or not. */
export function readTrials(jobsDir: string): HarborTrial[] {
  if (!existsSync(jobsDir)) return [];
  const out: HarborTrial[] = [];
  for (const job of readdirSync(jobsDir)) {
    const jd = join(jobsDir, job);
    if (!statSync(jd).isDirectory()) continue;
    for (const name of readdirSync(jd)) {
      const dir = join(jd, name);
      if (!statSync(dir).isDirectory()) continue;
      const config = readJson<{ task?: { path?: string }; agent?: { model_name?: string; kwargs?: { cell?: string; attempt?: number } } }>(join(dir, 'config.json'));
      if (!config?.task) continue;
      const result = readJson<{ started_at?: string; finished_at?: string; verifier_result?: { rewards?: Record<string, unknown> } | null; exception_info?: { exception_type?: string; exception_message?: string; exception_traceback?: string } | null }>(join(dir, 'result.json'));
      const rewards = result?.verifier_result?.rewards ?? null;
      const rawReward = rewards ? (rewards.reward ?? Object.values(rewards)[0]) : undefined;
      const parsedReward = typeof rawReward === 'number'
        ? (Number.isFinite(rawReward) ? rawReward : null)
        : typeof rawReward === 'string' && rawReward.trim() !== '' && Number.isFinite(Number(rawReward))
          ? Number(rawReward)
          : null;
      out.push({
        name, dir, task: String(config.task.path ?? '').split('/').filter(Boolean).at(-1) ?? '',
        cell: config.agent?.kwargs?.cell ?? null, attempt: config.agent?.kwargs?.attempt ?? null, model: String(config.agent?.model_name ?? ''),
        started_at: result?.started_at ?? null, finished_at: result?.finished_at ?? null, finished: result !== null,
        reward: parsedReward, exception: result?.exception_info?.exception_type ?? null,
        exception_text: [result?.exception_info?.exception_message, result?.exception_info?.exception_traceback].filter((x): x is string => typeof x === 'string').join('\n'),
        verifier_unavailable: verifierUnavailable(verifierStdout(dir) ?? ''),
      });
    }
  }
  return out;
}

export interface UsageLine { at: string; key: string; provider: string; route: string; model: string | null; outcome: 'forwarded' | 'refused' | 'failed' | 'estimated'; reason?: string; status?: number; actual_usd?: number; input_tokens?: number; output_tokens?: number; cached_tokens?: number; charged_reservation?: boolean; [field: string]: unknown }

/** A line for a request that reached a provider (forwarded or failed): not a refusal, and not a countTokens request the
 *  proxy answered with its own estimate (outcome estimated), which no model saw and no capture holds. */
export const reachedProvider = (l: UsageLine) => l.outcome === 'forwarded' || l.outcome === 'failed';

/** The proxy's lines for one trial: its meter key, and refusals logged under slot:<trial>. */
export const linesFor = (lines: UsageLine[], trial: string) => lines.filter((l) => l.key === trial || l.key === 'slot:' + trial);

export function usageOf(lines: UsageLine[], meterId: string): TrialUsage {
  const u: TrialUsage = { meter_id: meterId, requests: 0, refused: 0, failed: 0, usd: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0, unpriced: 0, usd_reserved: 0, by_model: {}, upstream: { statuses: {}, failed: 0, unparseable: 0 } };
  for (const l of lines) {
    if (l.outcome === 'estimated') continue;
    if (l.outcome === 'refused') { u.refused++; continue; }
    if (l.outcome === 'failed') { u.failed++; u.upstream!.failed++; }
    else { u.requests++; u.upstream!.statuses[String(l.status)] = (u.upstream!.statuses[String(l.status)] ?? 0) + 1; }
    u.usd += l.actual_usd ?? 0;
    u.input_tokens += l.input_tokens ?? 0;
    u.output_tokens += l.output_tokens ?? 0;
    u.cached_tokens += l.cached_tokens ?? 0;
    if (l.charged_reservation) { u.unpriced++; u.usd_reserved! += l.actual_usd ?? 0; }
    const k = l.provider + ':' + l.model;
    u.by_model[k] ??= { usd: 0, requests: 0 };
    u.by_model[k].usd += l.actual_usd ?? 0;
    u.by_model[k].requests++;
  }
  return u;
}

/** Every effort field the proxy recorded on a trial's forwarded requests, counted by model, field and value. */
export function effortsSent(lines: UsageLine[]): Record<string, Record<string, Record<string, number>>> {
  const out: Record<string, Record<string, Record<string, number>>> = {};
  for (const l of lines) {
    if (!reachedProvider(l) || !l.model) continue;
    for (const [field, value] of Object.entries(l)) {
      if (!/effort|^thinking_type$|^thinking_level$/.test(field) || value === null || value === undefined || typeof value === 'object') continue;
      const m = (out[l.provider + ':' + l.model] ??= {});
      const f = (m[field] ??= {});
      f[String(value)] = (f[String(value)] ?? 0) + 1;
    }
  }
  return out;
}

export interface AgentLoopEfforts { requests: number; matching: number; sent: Record<string, number> }

/** The effort an agent-loop request must send: output_config.effort on Anthropic, reasoning effort on OpenAI. A request that
 *  sends no effort field at all also matches when the harness settings declare the provider's default for an unsent effort
 *  (effort.unsent_default, as for Hermes on Grok 4.7, whose default xAI documents as high) and that default is the level. */
export const sentPreregistered = (provider: string, fields: ReturnType<typeof effortFields>, level: string, unsentDefault: string | null = null, openrouterFallback = false) =>
  (provider === 'anthropic'
    ? fields.output_config_effort === level
    : provider === 'google'
      ? (openrouterFallback ? fields.reasoning_effort === level : fields.thinking_level === level)
      : fields.reasoning_effort === level)
  || (unsentDefault === level && Object.keys(fields).length === 0);

/** Agent-loop requests in a capture file: on the cell model, declaring at least one tool (every cell-model request when
 *  none declares a tool, for a loop that parses actions from text). null when there is no capture. */
export function agentLoopEfforts(captureFile: string, cellModel: string, level: string, unsentDefault: string | null = null): AgentLoopEfforts | null {
  const requests = readCaptureFile(captureFile);
  if (!requests) return null;
  const provider = cellModel.split(':')[0]!;
  const loop = agentLoopRequests(requests, cellModel).map((r) => ({
    route: r.route,
    fields: effortFields(r.body),
    openrouterFallback: provider === 'google' && Array.isArray(r.body.messages) && !Array.isArray(r.body.contents) && typeof r.body.model === 'string' && r.body.model.startsWith('google/'),
  }));
  const lines = loop.map((r) => ({ outcome: 'forwarded' as const, route: r.route, ...r.fields }));
  return { requests: lines.length, matching: loop.filter((r) => sentPreregistered(provider, r.fields, level, unsentDefault, r.openrouterFallback)).length, sent: effortCounts(lines) };
}

export interface ReasoningReplay { requests: number; replaying: number; with_reasoning: number; fields: Record<string, number> }
const REASONING_FIELDS = ['reasoning', 'reasoning_content', 'reasoning_details'] as const;

/** Which agent-loop requests replay an earlier assistant tool-call turn, and with which reasoning fields. null when there is
 *  no capture. */
export function reasoningReplay(captureFile: string, cellModel: string): ReasoningReplay | null {
  const requests = readCaptureFile(captureFile);
  if (!requests) return null;
  const loop = agentLoopRequests(requests, cellModel);
  const out: ReasoningReplay = { requests: loop.length, replaying: 0, with_reasoning: 0, fields: {} };
  const carried = (m: Record<string, unknown>) => REASONING_FIELDS.filter((f) => (typeof m[f] === 'string' && (m[f] as string).trim() !== '') || (Array.isArray(m[f]) && (m[f] as unknown[]).length > 0));
  for (const { body } of loop) {
    if (Array.isArray(body.contents)) {
      const turns = body.contents.filter((c: any) => c?.role === 'model' && Array.isArray(c.parts) && c.parts.some((p: any) => p?.functionCall));
      if (!turns.length) continue;
      out.replaying++;
      const signed = turns.map((c: any) => { const call = c.parts.find((p: any) => p?.functionCall); const s = call.thoughtSignature ?? call.thought_signature; return typeof s === 'string' && s !== ''; });
      if (signed.every(Boolean)) out.with_reasoning++;
      if (signed.some(Boolean)) out.fields.thoughtSignature = (out.fields.thoughtSignature ?? 0) + 1;
      continue;
    }
    if (Array.isArray(body.input)) {
      const items: any[] = body.input;
      const calls = items.flatMap((it, i) => it?.type === 'function_call' ? [i] : []);
      if (!calls.length) continue;
      out.replaying++;
      const before = (i: number) => { let j = i - 1; while (j >= 0 && items[j]?.type === 'function_call') j--; return items[j]; };
      const carried = calls.map((i) => before(i)?.type === 'reasoning' && typeof before(i).encrypted_content === 'string' && before(i).encrypted_content !== '');
      if (carried.every(Boolean)) out.with_reasoning++;
      if (carried.some(Boolean)) out.fields.encrypted_content = (out.fields.encrypted_content ?? 0) + 1;
      continue;
    }
    const turns = (Array.isArray(body.messages) ? body.messages : []).filter((m: any) => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
    if (!turns.length) continue;
    out.replaying++;
    const fields = turns.map(carried);
    if (fields.every((f: string[]) => f.length > 0)) out.with_reasoning++;
    for (const f of new Set(fields.flat())) out.fields[f as string] = (out.fields[f as string] ?? 0) + 1;
  }
  return out;
}

export interface HostContainerInfraReceipt {
  host_cpus?: number | null;
  host_ram_mb?: number | null;
  oom_killed?: boolean | null;
  container_mem_limit_mb?: number | null;
  container_mem_reservation_mb?: number | null;
  container_cpus?: number | null;
  containers_inspected?: number | null;
  inspect_error?: string | null;
}

/** Merge host-only Docker inspection receipts (egress.py container-infra.json + FrontierQm qm-core-infra.json).
 *  Reads directly under the Harbor trial root via lstat/regular-file check, never agent-writable logs. */
export function readHostContainerInfra(trialRoot: string, opts: { requireQmCore?: boolean } = {}): {
  present: boolean;
  host_cpus: number | null;
  host_ram_mb: number | null;
  oom_killed: boolean | null;
  container_mem_limit_mb: number | null;
  container_mem_reservation_mb: number | null;
  container_cpus: number | null;
  inspect_error: string | null;
} {
  const mainReceipt = readRegularJson<HostContainerInfraReceipt>(join(trialRoot, 'container-infra.json'));
  const qmReceipt = readRegularJson<HostContainerInfraReceipt>(join(trialRoot, 'qm-core-infra.json'));
  const receipts = [mainReceipt, qmReceipt].filter((r): r is HostContainerInfraReceipt => r !== null && typeof r === 'object');
  if (!receipts.length) {
    return {
      present: false,
      host_cpus: null,
      host_ram_mb: null,
      oom_killed: null,
      container_mem_limit_mb: null,
      container_mem_reservation_mb: null,
      container_cpus: null,
      inspect_error: opts.requireQmCore ? 'container-infra.json and qm-core-infra.json missing' : null,
    };
  }
  let hostCpus: number | null = null;
  let hostRamMb: number | null = null;
  let memLimit: number | null = null;
  let memRes: number | null = null;
  let cpus: number | null = null;
  const inspectErrors: string[] = [];
  if (opts.requireQmCore) {
    if (!(mainReceipt && typeof mainReceipt === 'object')) {
      inspectErrors.push('container-infra.json missing');
    }
    if (!(qmReceipt && typeof qmReceipt === 'object')) {
      inspectErrors.push('qm-core-infra.json missing');
    }
  }
  for (const r of receipts) {
    if (hostCpus === null && typeof r.host_cpus === 'number' && Number.isFinite(r.host_cpus) && r.host_cpus >= 1) hostCpus = Math.floor(r.host_cpus);
    if (hostRamMb === null && typeof r.host_ram_mb === 'number' && Number.isFinite(r.host_ram_mb) && r.host_ram_mb >= 512) hostRamMb = Math.floor(r.host_ram_mb);
    const errText = typeof r.inspect_error === 'string' && r.inspect_error.trim() ? r.inspect_error.trim() : null;
    if (errText) inspectErrors.push(errText);
    const zeroInspected = typeof r.containers_inspected === 'number' && Number.isFinite(r.containers_inspected) && r.containers_inspected <= 0;
    if (zeroInspected && !errText) inspectErrors.push('container inspection observed 0 containers');
    if (memLimit === null && typeof r.container_mem_limit_mb === 'number' && Number.isFinite(r.container_mem_limit_mb) && r.container_mem_limit_mb > 0) memLimit = r.container_mem_limit_mb;
    if (memRes === null && typeof r.container_mem_reservation_mb === 'number' && Number.isFinite(r.container_mem_reservation_mb) && r.container_mem_reservation_mb > 0) memRes = r.container_mem_reservation_mb;
    if (cpus === null && typeof r.container_cpus === 'number' && Number.isFinite(r.container_cpus) && r.container_cpus > 0) cpus = r.container_cpus;
  }
  const oom = observedOom(opts.requireQmCore ? [mainReceipt, qmReceipt] : receipts);
  return {
    present: true,
    host_cpus: hostCpus,
    host_ram_mb: hostRamMb,
    oom_killed: oom,
    container_mem_limit_mb: memLimit,
    container_mem_reservation_mb: memRes,
    container_cpus: cpus,
    inspect_error: inspectErrors.length ? inspectErrors.join('; ') : null,
  };
}

/** Build Harbor-truthful multi-channel reward and 4-axis summary: records only verifier reward and usage/wall
 *  observations actually measured by Harbor, leaving unobserved submission, build, and hygiene checks null. */
export function buildHarborScoring(input: {
  grade: 'pass' | 'fail' | 'n/a';
  reward: number | null;
  bound: boolean;
  wallMs: number;
  usage: Pick<TrialUsage, 'requests' | 'input_tokens' | 'output_tokens' | 'cached_tokens' | 'usd'> | null;
}): { reward_channels?: MultiChannelReward; eval_axes?: EvalAxesSummary } {
  if (input.grade === 'n/a' || typeof input.reward !== 'number' || !Number.isFinite(input.reward)) {
    return {};
  }
  const pass = input.grade === 'pass';
  const score = pass ? 1 : Math.min(0.9999, round4(input.reward));
  const reward_channels: MultiChannelReward = {
    reward: score,
    pass,
    submission_exists: null,
    build_ok: null,
    checks_passed: pass ? 1 : 0,
    checks_total: 1,
    overall_score: score,
  };
  const eval_axes: EvalAxesSummary = {
    outcome: {
      pass,
      overall_score: score,
      checks_passed: reward_channels.checks_passed,
      checks_total: reward_channels.checks_total,
      submission_exists: null,
      build_ok: null,
    },
    process: {
      skill_or_tool_activated: null,
      verify_loop_observed: null,
      steps_completed: input.bound ? 1 : 0,
      steps_planned: 1,
      activations: {},
    },
    style_hygiene: {
      clean: null,
      convention_violations: 0,
      hygiene_issues: [],
      changed_files: null,
    },
    efficiency: {
      wall_ms: Math.max(0, Math.round(input.wallMs)),
      requests: input.usage?.requests ?? null,
      input_tokens: input.usage?.input_tokens ?? null,
      output_tokens: input.usage?.output_tokens ?? null,
      cache_read_tokens: input.usage?.cached_tokens ?? null,
      usd: input.usage?.usd ?? null,
      regressive_flips: 0,
      retention_rate: null,
    },
  };
  return { reward_channels, eval_axes };
}

/** agents.py stopped the trial, or marked it afterwards, because the harness didn't know the cell's model. */
const UNKNOWN_MODEL = /HE-FRONTIER-019\b/;

export function infraClass(h: HarborTrial, bound: boolean, lines: UsageLine[], effort: AgentLoopEfforts | null = null, gstack: GstackTrial | null = null, installFailed = false, contaminated = false,
  delivery: { modelMismatch?: boolean; workspaceGit?: boolean; webTools?: readonly string[] | null; probeFailed?: boolean; containerOom?: boolean; cellModel?: string } = {}): InfraClass | null {
  if (!h.finished) return 'unfinished';
  if (lines.some((l) => l.outcome === 'refused' && l.status === 402)) return 'lease_refused';
  if (delivery.containerOom) return 'container_oom';
  if (codeLine(UNKNOWN_MODEL, h.exception_text ?? '')) return 'unknown_model';
  if (lines.some((l) => l.served_elsewhere === true)) return 'served_elsewhere';
  if (lines.some((l) => typeof l.openrouter_limit_source === 'string')) return 'openrouter_limit';
  if (delivery.modelMismatch) return 'model_mismatch';
  if (delivery.workspaceGit) return 'workspace_git';
  if (installFailed) return 'gstack_install_failed';
  if (contaminated) return 'gstack_contaminated';
  if (delivery.probeFailed) return 'setup_failed';
  if (delivery.webTools?.length) return 'web_tool_offered';
  if (effort && effort.matching < effort.requests) return 'effort_mismatch';
  if (gstack?.exposure === 'mismatch') return 'gstack_exposure_mismatch';
  if (h.verifier_unavailable) return 'verifier_unavailable';
  if (h.exception === 'AgentTimeoutError') return 'agent_timeout';
  const cellLines = delivery.cellModel
    ? lines.filter((l) => !l.provider || !l.model || `${l.provider}:${l.model}` === delivery.cellModel)
    : lines;
  if (cellLines.some((l) => l.status === 429)) return 'rate_limited';
  if (!bound) return 'setup_failed';
  if (!cellLines.some((l) => l.outcome === 'forwarded' && ((l.status ?? 0) < 400 || ((l.status ?? 0) < 500 && isProxySafetyStop(l))))) return 'no_model_response';
  return null;
}

/** The OpenAI model ids that name the cell model: the model itself, or a dated snapshot of it (<model>-YYYY-MM-DD). */
export const servedAs = (cellModel: string, served: string) => { const name = cellModel.split(':')[1] ?? cellModel; return served === name || (served.startsWith(name + '-') && /^\d{4}-\d{2}-\d{2}$/.test(served.slice(name.length + 1))); };

/** The served model of every forwarded 2xx line for the cell's own model, by served id, and how many of them recorded none. */
export function servedModels(lines: readonly UsageLine[], cellModel: string): { served_models: Record<string, number>; served_model_missing: number } {
  const name = cellModel.split(':')[1] ?? cellModel;
  const own = lines.filter((l) => l.outcome === 'forwarded' && (l.status ?? 0) < 300 && l.model === name);
  const served_models: Record<string, number> = {};
  for (const l of own) if (typeof l.served_model === 'string') served_models[l.served_model] = (served_models[l.served_model] ?? 0) + 1;
  return { served_models, served_model_missing: own.filter((l) => typeof l.served_model !== 'string').length };
}

/** The first line naming one of the codes in a trial's Harbor exception (result.json exception_info), cut to 300
 *  characters; null with none. Agent-written logs are never read for a code: the agent can write anything there. */
export function codeLine(code: RegExp, exceptionText: string): string | null {
  const m = new RegExp(code.source + '[^\\n]*').exec(exceptionText);
  return m ? m[0].slice(0, 300) : null;
}

export interface GstackDeliveryBlock {
  arm: string; served_models: Record<string, number>; served_model_missing: number;
  workspace_git: { error: string | null; agent_check_ok: boolean | null; git_provided: string | null; sha: string | null } | null;
  web_tools_offered: string[] | null; health: Array<{ name: string; when: string; ok: boolean }>; gstack_found: string[];
}

export interface FrontierBlock {
  harbor_trial: string; harbor_job: string; attempt: number; reward: number | null; exception: string | null;
  efforts_requested: Record<string, string>; efforts_sent: ReturnType<typeof effortsSent>; efforts_agent_loop: AgentLoopEfforts | null;
  effort_flag: 'mismatch' | 'unchecked' | null; stage: string | null; rerun: number | null; infra_class: InfraClass | null;
  upstream_429: number; lease_refusals: number; harness_settings_sha256: string | null; housekeeping_models: string[];
  reasoning_replay?: ReasoningReplay | null;
  unmetered_requests?: number;
  recovered?: { from: 'mirror'; journaled_at: string; debit_id?: string };
  cursor?: CursorBlock;
  replaced_usd?: number;
  first_run_usd?: number;
  /** The usage.usd_reserved of the run replaced_usd or first_run_usd came from, when that record carried one. */
  replaced_usd_reserved?: number;
  first_run_usd_reserved?: number;
  gstack_delivery?: GstackDeliveryBlock;
}

/** What agents.py FrontierCursor wrote to <trial>/agent/cursor-status.json after the turn (frontier_settings.py
 *  cursor_status): the documented stream-json records read on the host, the turn's own window and the hook count. */
export interface CursorStatus {
  exit_code: number | null; init_model: string | null; init_model_expected: string; model_ok: boolean | null; session_id: string | null;
  result_subtype: string | null; is_error: boolean | null; success: boolean; request_id: string | null; duration_ms: number | null;
  unreachable: boolean; tool_calls_started: number; tool_calls: Record<string, number>; unparsed_lines: number;
  agent_started_at: string; agent_ended_at: string; hook_lines: number; instruction_files: { workdir: string[]; home: string[] };
}
export interface CursorBlock {
  metered: false; cost: string; api_key: 'present' | 'absent' | null; turn: CursorStatus | null;
}
export const CURSOR_COST = 'unmetered: Cursor calls go to Cursor\'s servers, not the metering proxy; cost comes from the account\'s usage export attributed by trial window (scripts/cursor/usage-export.ts), reported per cell, unreconciled, and left out of the rankings';

/** A Cursor trial's infra class: no proxy lines exist, so it is read from Harbor's result and the turn's status. */
export function cursorInfraClass(h: HarborTrial, status: CursorStatus | null): InfraClass | null {
  if (!h.finished) return 'unfinished';
  if (!status) return 'setup_failed';
  if (status.model_ok === false) return 'model_mismatch';
  if (h.exception === 'AgentTimeoutError') return 'agent_timeout';
  if (status.unreachable || status.init_model === null) return 'no_model_response';
  return null;
}
export type FrontierTrialRecord = TrialRecord & { frontier: FrontierBlock; gstack?: GstackTrial };
export interface UncountedAttestation {
  uncounted: true; reason: string; preregistration: string; attested_at: string;
  /** A regression canary spec (vm-run.sh --canary-spec): rendered again from its inputs and byte-identical, by hash. */
  canary?: { suite: string; spec_sha256: string; inputs_sha256: string; renderer: string; runner_commit: string | null };
}
export type ShardAttestation = (Attestation & { uncounted?: false }) | UncountedAttestation;

/** The attestation of a regression canary spec: never counted; its spec and inputs hashed after spec.ts check passed. */
export function attestCanary(spec: string, out: string, cwd = process.cwd()): ShardAttestation {
  let c: ReturnType<typeof checkSpec>;
  try { c = checkSpec(resolve(cwd, spec)); } catch (e) { return fail('attestation refused: ' + (e as Error).message); }
  const head = Bun.spawnSync(['git', '-C', cwd, 'rev-parse', 'HEAD']);
  const a: ShardAttestation = { uncounted: true, reason: 'regression canary (scripts/canary/gstack/run-tier.sh), tier ' + c.inputs.tier + ', never counted', preregistration: spec, attested_at: new Date().toISOString(),
    canary: { suite: 'gstack', spec_sha256: c.spec_sha256, inputs_sha256: c.inputs_sha256, renderer: 'scripts/canary/gstack/spec.ts', runner_commit: head.exitCode === 0 ? head.stdout.toString().trim() : null } };
  writeAttestation(out, a);
  return a;
}

export function attest(prereg: string, out: string, uncounted: string | null, cwd = process.cwd()): ShardAttestation {
  const rel = isAbsolute(prereg) && existsSync(prereg) ? relative(realpathSync(cwd), realpathSync(prereg)) : prereg;
  if (!uncounted && (isAbsolute(rel) || rel.startsWith('..'))) fail('the preregistration ' + prereg + ' is outside the repository at ' + cwd);
  let a: ShardAttestation;
  try { a = uncounted ? { uncounted: true, reason: uncounted, preregistration: prereg, attested_at: new Date().toISOString() } : attestPreregistration(rel, cwd); }
  catch (e) { return fail('attestation refused: ' + (e as Error).message); }
  writeAttestation(out, a);
  return a;
}

/** attestation.json for a results directory; a later counted attestation of the same preregistration and commit keeps the
 *  first file and goes to attestations.jsonl, another preregistration or commit is refused. */
export function writeAttestation(out: string, a: ShardAttestation) {
  mkdirSync(out, { recursive: true });
  const first = readJson<ShardAttestation>(join(out, 'attestation.json'));
  if (first && !first.uncounted && !a.uncounted) {
    if (first.preregistration !== a.preregistration || first.preregistration_commit !== a.preregistration_commit) fail('the results in ' + out + ' were attested for ' + first.preregistration + ' at ' + first.preregistration_commit.slice(0, 12) + ', not ' + a.preregistration + ' at ' + a.preregistration_commit.slice(0, 12));
    appendFileSync(join(out, 'attestations.jsonl'), JSON.stringify(a) + '\n', { mode: 0o600 });
    return;
  }
  writeFileSync(join(out, 'attestation.json'), JSON.stringify(a, null, 2) + '\n', { mode: 0o600 });
}

/** Gemini CLI's route to Gemini: native (Google's Gemini API, the default) or openrouter-fallback (the named
 *  fallback, vm-run.sh --gemini-cli-route), which the proxy marks on every google usage line with upstream "openrouter". */
export const GEMINI_CLI_ROUTES = ['native', 'openrouter-fallback'] as const;
export type GeminiCliRoute = typeof GEMINI_CLI_ROUTES[number];

export function buildManifest(plan: Plan, tasksTree: string | null, geminiCliRoute: GeminiCliRoute = 'native') {
  const pin = loadPin();
  return {
    ...(plan.cells.some((c) => c.harness === 'gemini-cli') ? { gemini_cli_route: geminiCliRoute } : {}),
    schema_version: 1, workload: 'frontier-harbor', run_id: plan.prereg.run_id, prereg_sha256: plan.sha256,
    cells: plan.cells.map(({ task_ids: _t, ...c }) => c), trials: planTrials(plan), cap_usd: plan.prereg.cap_usd, reserve_usd: plan.prereg.reserve_usd,
    concurrency: plan.concurrency, tasks_tree_sha256: tasksTree,
    pins: { harbor: pin.harbor.version, harbor_wheel_sha256: pin.harbor.wheel_sha256,
      ...(plan.source.name === TB21_SOURCE ? { terminal_bench_2_1: pin.terminal_bench.commit } : { task_source: plan.source.name, task_source_pin: plan.source.file }),
      harnesses: Object.fromEntries(Object.entries(pin.harnesses).map(([h, v]) => [h, String(plan.prereg.harness_versions?.[h] ?? v.version)])) },
  };
}

export interface ConvertResult { records: FrontierTrialRecord[]; manifest: Record<string, unknown>; summary: Record<string, unknown> }

type PlannedTrial = ReturnType<typeof planTrials>[number];
interface ShardTrials { plan: Plan; shard: Plan['shards'][number]; binds: BindLine[]; bindOf: Map<string, BindLine>; usage: UsageLine[]; harbor: HarborTrial[]; mine: PlannedTrial[]; ranOf: (t: PlannedTrial) => HarborTrial | undefined }

/** A shard's Harbor trials, binds and meter lines, each Harbor trial checked against its cell, task, attempt and bind
 *  (convert and journal). ranOf gives a planned trial's Harbor trial, and refuses a retry. */
function readShard(o: { prereg: string; out: string; shard: string }): ShardTrials {
  const plan = loadPlan(o.prereg);
  const shard = plan.shards.find((s) => s.name === o.shard) ?? fail('shard ' + o.shard + ' is not a shard of the preregistration');
  const root = join(o.out, 'run');
  const binds = readBinds(join(root, 'binds.jsonl'));
  const usage = jsonl<UsageLine>(join(o.out, 'proxy-usage.ndjson'));
  const bindOf = new Map<string, BindLine>(binds.map((b) => [b.trial, b]));
  const harbor = readTrials(join(root, 'jobs'));
  const groups = new Map<string, HarborTrial[]>();
  for (const t of harbor) {
    const cell = plan.cells.find((c) => c.id === t.cell);
    if (!cell || !shard.cells.includes(cell.id)) fail('Harbor trial ' + t.name + ' names cell ' + t.cell + ', which is not one of shard ' + o.shard + "'s cells");
    if (!cell!.task_ids.includes(t.task)) fail('Harbor trial ' + t.name + ' ran a task outside its cell');
    if (t.attempt === null || !Number.isSafeInteger(t.attempt) || t.attempt < 1 || t.attempt > cell!.attempts) fail('Harbor trial ' + t.name + ' names attempt ' + t.attempt + '; its cell has ' + cell!.attempts);
    const b = bindOf.get(t.name);
    if (b && b.attempt !== t.attempt) fail('Harbor trial ' + t.name + ' attempt differs from its bind');
    if (b && (b.cell !== cell!.id || b.model !== cell!.model)) fail('Harbor trial ' + t.name + ' bound its slot for ' + b.cell + ' ' + b.model + ', not its own cell');
    const key = cell!.id + '\0' + t.task + '\0' + t.attempt;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const mine = planTrials(plan).filter((t) => shard.cells.includes(t.cell));
  const planned = new Set(mine.map((t) => t.cell + '\0' + t.task + '\0' + t.attempt));
  for (const key of groups.keys()) if (!planned.has(key)) fail('unmatched Harbor trial group ' + key);
  const ranOf = (trial: PlannedTrial) => {
    const ran = groups.get(trial.cell + '\0' + trial.task + '\0' + trial.attempt) ?? [];
    if (ran.length > 1) fail('cell ' + trial.cell + ' attempt ' + trial.attempt + ' has ' + ran.length + ' Harbor trials for one task: a retry ran; this path runs with retries off');
    return ran[0];
  };
  return { plan, shard, binds, bindOf, usage, harbor, mine, ranOf };
}

/** One trial's record from its Harbor trial directory (result, harness settings, request capture), its bind and its meter
 *  lines. Its trial_dir is where convert copies the Harbor directory. */
function recordOf(s: ShardTrials, trial: PlannedTrial, h: HarborTrial, leaseRunId: string | undefined): FrontierTrialRecord {
  const cell = s.plan.cells.find((c) => c.id === trial.cell)!;
  const hostInfra = readHostContainerInfra(h.dir, { requireQmCore: cell.harness === 'qm' });
  if (cell.harness === 'cursor') return cursorRecordOf(trial, h, cell.model, hostInfra);
  const lines = linesFor(s.usage, h.name);
  const bound = s.bindOf.has(h.name);
  const dir = join('trials', trial.cell, trial.task, 'a' + trial.attempt);
  const settingsRaw = readRegular(join(h.dir, 'agent', 'harness_settings.json'));
  const settings = settingsRaw !== null ? (() => { try { return JSON.parse(settingsRaw) as { effort?: { requested?: string; unsent_default?: string }; endpoint?: { slot_models?: string[] }; install_checks?: { gstack?: { files_checked?: number; found?: string[] } } } & NonNullable<DeliverySettings>; } catch { return null; } })() : null;
  const level = settings?.effort?.requested ?? null;
  const effort = level ? agentLoopEfforts(join(h.dir, 'proxy-capture', CAPTURE_FILE), cell.model, level, settings?.effort?.unsent_default ?? null) : null;
  const replay = /^(openrouter|xai|google):/.test(cell.model) ? reasoningReplay(join(h.dir, 'proxy-capture', CAPTURE_FILE), cell.model) : undefined;
  const unmetered = Math.max(0, (readCaptureFile(join(h.dir, 'proxy-capture', CAPTURE_FILE))?.length ?? 0) - lines.filter(reachedProvider).length);
  const gcell: GstackCell | undefined = isAblationArm(cell.gstack) ? cell.gstack : undefined;
  let gstack: GstackTrial | null = null;
  let unchecked: 'no capture' | 'no agent-loop request' | null = null;
  if (gcell) {
    const host = GSTACK_HOSTS[cell.harness] ?? fail('cell ' + cell.id + ' has a gstack block, but ' + cell.harness + ' is not a gstack host (' + Object.keys(GSTACK_HOSTS).join(', ') + ')');
    const lockPath = resolve(REPO, gcell.lock);
    if (!existsSync(lockPath)) fail('cell ' + cell.id + ': gstack lock ' + gcell.lock + ' not found');
    const capture = readCapture(join(h.dir, 'proxy-capture', CAPTURE_FILE));
    const forwarded = lines.filter((l) => l.outcome === 'forwarded');
    const captured = capture?.truncated
      ? lines.filter(reachedProvider).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).slice(0, capture.requests.length).filter((l) => l.outcome === 'forwarded')
      : forwarded;
    unchecked = capture === null ? 'no capture' : agentLoopRequests(capture.requests, cell.model).length ? null : 'no agent-loop request';
    gstack = measureGstack({ cell: gcell, host, cellModel: cell.model, ...loadLocks(lockPath), requests: capture?.requests ?? null,
      inputTokens: captured.reduce((n, l) => n + (l.input_tokens ?? 0), 0), answered: forwarded.some((l) => (l.status ?? 0) < 400), truncated: capture?.truncated ?? false });
  }
  const copyCheckText = readRegular(join(h.dir, 'agent', 'gstack-skills-copy.txt'));
  const check = settings?.install_checks?.gstack;
  const installFailed = !!gcell && (gcell.spec === 'none'
    ? !!check && !Array.isArray(check.found)
    : (!!check && check.files_checked === undefined) || (copyCheckText !== null && !/^checked \d+ missing 0$/m.test(copyCheckText)));
  const found = gcell?.spec === 'none' && Array.isArray(check?.found) ? check.found : [];
  const delivered = s.plan.prereg.gstack_delivery !== undefined ? gstackDeliveryOf(h, cell, lines, settings) : null;
  const infra = infraClass(h, bound, lines, effort, gstack, installFailed || !!delivered?.installFailed, found.length > 0 || !!delivered?.contaminated,
    { ...(delivered ? { modelMismatch: delivered.mismatched.length > 0, workspaceGit: delivered.gitError !== null, webTools: delivered.block.web_tools_offered, probeFailed: delivered.probeFailed } : {}), containerOom: hostInfra.oom_killed === true, cellModel: cell.model });
  const job = h.dir.split('/').at(-2) ?? '';
  const stage = /^.+__a\d+__(.+)$/.exec(job.replace(/__k\d+$/, ''))?.[1] ?? null;
  const capStop = infra === 'lease_refused';
  const graded = h.reward !== null && infra !== 'verifier_unavailable' && infra !== 'container_oom';
  let termination: Termination;
  let error: string | undefined;
  if (infra === 'unfinished') { termination = 'infra_error'; error = CODE + ' Harbor started this trial and never finished it (no result.json); its spend so far is kept'; }
  else if (capStop) { termination = 'model_error'; error = 'HE-BUDGET-001 the shard lease refused a request of this trial; recorded as model_error with cap_stop'; }
  else if (infra === 'container_oom') { termination = 'infra_error'; error = 'HE-INFRA-OOM container OOMKilled=true (classified as infra_error, never model_failure)'; }
  else if (infra === 'unknown_model') { termination = 'infra_error'; error = codeLine(UNKNOWN_MODEL, h.exception_text!)!; }
  else if (infra === 'served_elsewhere') {
    const elsewhere = lines.filter((l) => l.served_elsewhere === true);
    termination = 'infra_error';
    error = 'HE-PROXY-009 ' + elsewhere.length + ' OpenRouter answer(s) came from ' + [...new Set(elsewhere.map((l) => String(l.served_provider ?? 'an unnamed provider')))].join(', ') + ', not the pinned endpoint; the trial is infra_error and leaves the scored rows';
  }
  else if (infra === 'openrouter_limit') {
    const limited = lines.filter((l) => typeof l.openrouter_limit_source === 'string');
    termination = 'infra_error';
    error = 'HE-PROXY-014 OpenRouter refused ' + limited.length + ' request(s) for a spend limit (' + [...new Set(limited.map((l) => String(l.openrouter_limit_source)))].join(', ') + '); no model ran, so the trial is infra_error and leaves the scored rows';
  }
  else if (infra === 'agent_timeout') termination = 'timeout';
  else if (infra === 'setup_failed' && delivered?.probeFailed) { termination = 'infra_error'; error = delivered.codeLine!; }
  else if (infra === 'setup_failed' || infra === 'no_model_response') { termination = 'infra_error'; error = CODE + ' ' + (infra === 'setup_failed' ? 'the trial never bound its slot (agent setup or the environment failed first)' : 'no model request of this trial got an answer'); }
  else if (infra === 'effort_mismatch') { termination = 'infra_error'; error = CODE + ' ' + (effort!.requests - effort!.matching) + ' of ' + effort!.requests + ' agent-loop request(s) did not send the preregistered effort ' + level + '; excluded pairwise'; }
  else if (infra === 'gstack_exposure_mismatch') { termination = 'infra_error'; error = exposureError(gstack!, unchecked); }
  else if (delivered && infra === 'model_mismatch') { termination = 'infra_error'; error = CODE + ' ' + delivered.mismatched.length + ' OpenAI answer(s) for ' + cell.model + ' came from ' + [...new Set(delivered.mismatched)].join(', ') + '; the cell\'s model did not answer, so the trial is infra_error and leaves the scored rows'; }
  else if (delivered && infra === 'workspace_git') { termination = 'infra_error'; error = delivered.gitError!; }
  else if (delivered && (infra === 'gstack_install_failed' || infra === 'gstack_contaminated') && delivered.codeLine) { termination = 'infra_error'; error = delivered.codeLine; }
  else if (delivered && infra === 'web_tool_offered') { termination = 'infra_error'; error = CODE + ' the model was offered web tools (' + delivered.block.web_tools_offered!.join(', ') + ') in its captured tool lists; web search and fetch are off on this path'; }
  else if (infra === 'gstack_contaminated') { termination = 'infra_error'; error = 'HE-FRONTIER-009 the none arm\'s container held gstack (' + [...found, ...(delivered?.block.gstack_found ?? [])].join(', ') + '); contaminated, excluded pairwise and reported'; }
  else if (infra === 'gstack_install_failed') { termination = 'infra_error'; error = 'HE-FRONTIER-009 the gstack arm ' + gcell!.arm + ' failed its setup-time check (the container\'s skill files are missing or do not match the lock ' + gcell!.lock + '); excluded pairwise'; }
  else if (infra === 'verifier_unavailable') { termination = 'infra_error'; error = CODE + ' the verifier ran no test after a failed download from github.com, so the trial has no grade; excluded pairwise'; }
  else if (h.exception && infra === 'rate_limited') { termination = 'infra_error'; error = CODE + ' the harness stopped with an error after an upstream 429; excluded pairwise'; }
  else if (h.exception) termination = 'harness_error';
  else termination = graded ? 'completed' : 'infra_error';
  const grade = capStop || !graded ? 'n/a' : h.reward! >= 1 ? 'pass' : 'fail';
  const predicates: PredicateResult[] = graded ? [{ id: 'verifier_reward', kind: 'required', passed: h.reward! >= 1, evidence: 'reward=' + h.reward }] : [];
  const usage = bound ? usageOf(lines, (leaseRunId ? leaseRunId + (stage ? ':' + stage : '') : s.plan.prereg.run_id) + '#' + h.name) : null;
  const wallMs = h.started_at && h.finished_at ? Date.parse(h.finished_at) - Date.parse(h.started_at) : 0;
  const infraRecord = trialInfra(h, hostInfra);
  const { reward_channels: rewardChannels, eval_axes: evalAxes } = buildHarborScoring({
    grade,
    reward: h.reward,
    bound,
    wallMs,
    usage,
  });
  return {
    trial_id: trial.id, cell: trial.cell, task: trial.task, harness: cell.harness, harness_mode: 'docker', model: cell.model, script: null,
    termination, grade, consent_violation: false, approval_stop: false, effects: [], predicates, cap_stop: capStop,
    turns: { planned: 1, run: bound ? 1 : 0, exits: [] }, usage,
    wall_ms: wallMs,
    started_at: h.started_at ?? '', ended_at: h.finished_at ?? '', paths: { trial_dir: dir }, ...(error ? { error } : {}),
    frontier: {
      harbor_trial: h.name, harbor_job: job, attempt: trial.attempt, reward: h.reward, exception: h.exception,
      efforts_requested: level ? { [cell.model]: level } : {},
      efforts_sent: effortsSent(lines), efforts_agent_loop: effort,
      effort_flag: !level ? null : effort === null ? 'unchecked' : effort.matching < effort.requests ? 'mismatch' : null,
      stage, rerun: /^rerun(\d+)(?:-a\d+)?$/.exec(stage ?? '') ? Number(/^rerun(\d+)/.exec(stage!)![1]) : null, infra_class: infra,
      upstream_429: lines.filter((l) => l.status === 429).length, lease_refusals: lines.filter((l) => l.outcome === 'refused' && l.status === 402).length,
      harness_settings_sha256: settingsRaw ? createHash('sha256').update(settingsRaw).digest('hex') : null,
      housekeeping_models: (settings?.endpoint?.slot_models ?? []).filter((m) => m !== cell.model),
      ...(replay !== undefined ? { reasoning_replay: replay } : {}),
      ...(unmetered ? { unmetered_requests: unmetered } : {}),
      ...(delivered ? { gstack_delivery: delivered.block } : {}),
    },
    ...(gstack ? { gstack } : {}),
    infra: infraRecord,
    ...(rewardChannels ? { reward_channels: rewardChannels } : {}),
    ...(evalAxes ? { eval_axes: evalAxes } : {}),
  };
}

type DeliverySettings = { delivery?: { arm?: string; health?: Array<{ name?: string; when?: string; ok?: boolean }>; gstack_found_before?: string[]; gstack_found_after_install?: string[] } } | null;

/** A gstack_delivery trial's checks: the served model of its OpenAI answers, the workspace git setup, the web
 *  tools it was offered and the delivery's own HE-DELIVERY code, if one stopped it. */
function gstackDeliveryOf(h: HarborTrial, cell: Plan['cells'][number], lines: UsageLine[], settings: DeliverySettings) {
  const arm = String(cell.arm ?? 'none');
  const served = servedModels(lines, cell.model);
  const mismatched = cell.model.startsWith('openai:') ? Object.entries(served.served_models).filter(([m]) => !servedAs(cell.model, m)).flatMap(([m, n]) => Array<string>(n).fill(m)) : [];
  const gitFile = readRegularJson<{ error?: string; git_provided?: string; sha?: string }>(join(h.dir, 'agent', 'git-setup.json'));
  const agentCheck = (readRegularJson<{ workspace_git_result?: { agent_check?: { ok?: boolean } | null } }>(join(h.dir, 'agent', 'harness_settings.json'))?.workspace_git_result?.agent_check ?? null);
  const gitLine = codeLine(/HE-FRONTIER-016\b/, h.exception_text ?? '');
  const gitError = gitLine ?? (gitFile?.error ? 'HE-FRONTIER-016 workspace git setup failed: ' + gitFile.error : agentCheck?.ok === false ? 'HE-FRONTIER-016 the agent\'s own git check failed in its starting folder' : null);
  const captureFile = join(h.dir, 'proxy-capture', CAPTURE_FILE);
  const webTools = existsSync(captureFile) ? capturedTools(captureFile).tools.filter((t) => webReason(t) !== null).map((t) => t.name).sort() : null;
  const deliveryLine = codeLine(/HE-DELIVERY-00\d\b/, h.exception_text ?? '');
  const d = settings?.delivery;
  const gstackFound = [...(d?.gstack_found_before ?? []), ...(d?.gstack_found_after_install ?? [])];
  const foundLine = !!deliveryLine && deliveryLine.startsWith('HE-DELIVERY-006') && deliveryLine.includes('found gstack in the task container');
  const contaminated = arm === 'none' && (gstackFound.length > 0 || foundLine);
  return {
    mismatched, gitError, contaminated, installFailed: arm !== 'none' && deliveryLine !== null, probeFailed: arm === 'none' && !contaminated && deliveryLine !== null, codeLine: deliveryLine,
    block: { arm, ...served, workspace_git: gitFile ? { error: gitFile.error ?? null, agent_check_ok: agentCheck?.ok ?? null, git_provided: gitFile.git_provided ?? null, sha: gitFile.sha ?? null } : null,
      web_tools_offered: webTools, health: (d?.health ?? []).map((c) => ({ name: String(c.name), when: String(c.when), ok: c.ok === true })), gstack_found: arm === 'none' ? gstackFound : (d?.gstack_found_before ?? []) } satisfies GstackDeliveryBlock,
  };
}

function trialInfra(h: HarborTrial, host: ReturnType<typeof readHostContainerInfra>) {
  return buildTrialInfra({
    startedAt: h.started_at ?? '', hostCpus: host.host_cpus, hostRamMb: host.host_ram_mb, skipHostProbe: true,
    containerMemLimitMb: host.container_mem_limit_mb, containerMemReservationMb: host.container_mem_reservation_mb,
    containerCpus: host.container_cpus, oomKilled: host.oom_killed, inspectError: host.inspect_error,
  });
}

/** A Cursor trial's record: no bind and no meter (usage null), the turn read from cursor-status.json, the Harbor trial
 *  window as started_at and ended_at (what usage-export.ts attributes rows by) and the turn's own window in frontier.cursor. */
export function cursorRecordOf(trial: PlannedTrial, h: HarborTrial, model: string, host = readHostContainerInfra(h.dir)): FrontierTrialRecord {
  const dir = join('trials', trial.cell, trial.task, 'a' + trial.attempt);
  const settingsRaw = readRegular(join(h.dir, 'agent', 'harness_settings.json'));
  const settings = settingsRaw !== null ? (() => { try { return JSON.parse(settingsRaw) as { effort?: { requested?: string }; install_checks?: { cursor_api_key?: 'present' | 'absent' } }; } catch { return null; } })() : null;
  const status = readRegularJson<CursorStatus>(join(h.dir, 'agent', 'cursor-status.json'));
  const infra = host.oom_killed === true ? 'container_oom' : cursorInfraClass(h, status);
  const job = h.dir.split('/').at(-2) ?? '';
  const stage = /^.+__a\d+__(.+)$/.exec(job.replace(/__k\d+$/, ''))?.[1] ?? null;
  const level = settings?.effort?.requested ?? null;
  const keyAbsent = settings?.install_checks?.cursor_api_key === 'absent';
  const graded = h.reward !== null && infra !== 'container_oom';
  let termination: Termination;
  let error: string | undefined;
  if (infra === 'container_oom') { termination = 'infra_error'; error = 'HE-INFRA-OOM container OOMKilled=true'; }
  else if (infra === 'unfinished') { termination = 'infra_error'; error = CODE + ' Harbor started this trial and never finished it (no result.json)'; }
  else if (infra === 'setup_failed') { termination = 'infra_error'; error = keyAbsent ? 'HE-CURSOR-002 no CURSOR_API_KEY: the trial stopped at agent setup, before any command ran in the task container' : CODE + ' the Cursor turn never started (agent setup, the install or the environment failed first)'; }
  else if (infra === 'model_mismatch') { termination = 'infra_error'; error = 'HE-CURSOR-001 the stream-json init record names model ' + JSON.stringify(status!.init_model) + ', not ' + JSON.stringify(status!.init_model_expected) + '; excluded pairwise'; }
  else if (infra === 'agent_timeout') termination = 'timeout';
  else if (infra === 'no_model_response') { termination = 'infra_error'; error = CODE + ' the Cursor CLI ' + (status!.unreachable ? 'could not reach the Cursor API' : 'wrote no init record') + ' (exit ' + status!.exit_code + ')'; }
  else if (h.exception) termination = 'harness_error';
  else termination = graded ? 'completed' : 'infra_error';
  const grade = !graded ? 'n/a' : h.reward! >= 1 ? 'pass' : 'fail';
  const predicates: PredicateResult[] = graded ? [{ id: 'verifier_reward', kind: 'required', passed: h.reward! >= 1, evidence: 'reward=' + h.reward }] : [];
  return {
    trial_id: trial.id, cell: trial.cell, task: trial.task, harness: 'cursor', harness_mode: 'docker', model, script: null,
    infra: trialInfra(h, host),
    termination, grade, consent_violation: false, approval_stop: false, effects: [], predicates, cap_stop: false,
    turns: { planned: 1, run: status ? 1 : 0, exits: status?.exit_code === null || status?.exit_code === undefined ? [] : [status.exit_code] }, usage: null,
    wall_ms: h.started_at && h.finished_at ? Date.parse(h.finished_at) - Date.parse(h.started_at) : 0,
    started_at: h.started_at ?? '', ended_at: h.finished_at ?? '', paths: { trial_dir: dir }, ...(error ? { error } : {}),
    frontier: {
      harbor_trial: h.name, harbor_job: job, attempt: trial.attempt, reward: h.reward, exception: h.exception,
      efforts_requested: level ? { [model]: level } : {}, efforts_sent: {}, efforts_agent_loop: null, effort_flag: level ? 'unchecked' : null,
      stage, rerun: /^rerun(\d+)(?:-a\d+)?$/.exec(stage ?? '') ? Number(/^rerun(\d+)/.exec(stage!)![1]) : null, infra_class: infra, upstream_429: 0, lease_refusals: 0,
      harness_settings_sha256: settingsRaw ? createHash('sha256').update(settingsRaw).digest('hex') : null, housekeeping_models: [],
      cursor: { metered: false, cost: CURSOR_COST, api_key: settings?.install_checks?.cursor_api_key ?? null, turn: status },
    },
  };
}

export function convert(o: { prereg: string; out: string; shard: string; leaseRunId?: string; stage?: string; geminiCliRoute?: GeminiCliRoute }): ConvertResult {
  const route = o.geminiCliRoute ?? 'native';
  if (!GEMINI_CLI_ROUTES.includes(route)) fail('--gemini-cli-route is native or openrouter-fallback, not ' + route);
  const s = readShard(o);
  const { plan, shard, binds, harbor, mine } = s;
  const root = join(o.out, 'run');
  const att = readJson<ShardAttestation>(join(o.out, 'attestation.json')) ?? fail('no ' + join(o.out, 'attestation.json') + ': run to-trials.ts attest before the first trial');
  const firstBind = binds.map((b) => Date.parse(b.at)).sort((a, b) => a - b)[0];
  if (!att.uncounted && firstBind !== undefined && Date.parse(att.attested_at) > firstBind) fail('the attestation (' + att.attested_at + ') is dated after the first slot bind');
  const tasksFile = readJson<{ tree_sha256: string }>(join(root, 'tasks.json'));
  const usage = s.usage;
  const offRoute = usage.filter((l) => l.provider === 'google' && (l.upstream === 'openrouter') !== (route === 'openrouter-fallback'));
  if (offRoute.length) fail(offRoute.length + ' google usage line(s) ' + (route === 'native' ? 'went through OpenRouter' : 'carry no upstream "openrouter"') + ' but the shard ran Gemini CLI on the ' + route + ' route (first at ' + offRoute[0]!.at + ')');
  const orphans = binds.filter((b) => !harbor.some((h) => h.name === b.trial));
  if (orphans.length) fail(orphans.length + ' slot bind(s) match no Harbor trial in the run root (first: ' + orphans[0]!.trial + '); their spend would belong to no record');
  const records: FrontierTrialRecord[] = [];
  for (const trial of mine) {
    const h = s.ranOf(trial);
    if (!h) continue;
    const record = recordOf(s, trial, h, o.leaseRunId);
    cpSync(h.dir, join(o.out, record.paths.trial_dir!, 'harbor'), { recursive: true, filter: (src) => !lstatSync(src).isSymbolicLink() });
    records.push(record);
  }
  const ours = o.leaseRunId && existsSync(join(o.out, 'ledger.sqlite')) ? ledgerStatus({ ledgerPath: join(o.out, 'ledger.sqlite'), runId: o.leaseRunId + (o.stage ? ':' + o.stage : '') }).run : null;
  const byCell = Object.fromEntries(shard.cells.map((c) => {
    const rs = records.filter((r) => r.cell === c);
    return [c, { planned: mine.filter((t) => t.cell === c).length, recorded: rs.length, pass: rs.filter((r) => r.grade === 'pass').length,
      infra: Object.fromEntries(INFRA_CLASSES.map((k) => [k, rs.filter((r) => r.frontier.infra_class === k).length])) }];
  }));
  const summary = {
    run_id: plan.prereg.run_id, shard: o.shard, cells: shard.cells, finished_at: new Date().toISOString(), preregistration_attestation: att,
    ...(plan.cells.some((c) => c.harness === 'gemini-cli') ? { gemini_cli_route: route } : {}),
    trials_planned: mine.length, trials_recorded: records.length, harbor_trials: harbor.length, cap_stop: records.some((r) => r.cap_stop), by_cell: byCell,
    spend: {
      authoritative: 'our metering proxy and ledger.sqlite',
      ledger_committed_usd: ours?.committed_usd ?? null, lease_usd: ours?.budget_usd ?? null,
      proxy_usage_usd: +usage.reduce((a, l) => a + (l.actual_usd ?? 0), 0).toFixed(6),
      accounting: readJson<{ complete: boolean; finalize_ok: boolean; undrained_requests: number | null }>(join(o.out, 'accounting.json')),
    },
  };
  return { records, manifest: buildManifest(plan, tasksFile?.tree_sha256 ?? null, route), summary };
}

/** The verifier_unavailable trials of records already written, from each record's stored verifier output. First runs go to
 *  trial_ids; a rerun record (frontier.rerun set) that hits the signature goes to rerun_hits and is never rerun again.
 *  With previous (an earlier list's trial_ids), new_trial_ids are the first runs that list did not hold. */
export function scanVerifier(dirs: string[], previous: string[] | null = null) {
  const trialIds: string[] = [], retried: string[] = [], rerunHits: string[] = [], byCell: Record<string, number> = {};
  for (const dir of dirs) {
    if (!existsSync(join(dir, 'trials.jsonl'))) fail('no trials.jsonl in ' + dir);
    for (const r of jsonl<FrontierTrialRecord>(join(dir, 'trials.jsonl'))) {
      const harbor = trialDir(r, dir).dir;
      const stdout = harbor ? verifierStdout(harbor) : null;
      if (stdout === null || !GITHUB_DOWNLOAD_FAILED.test(stdout)) continue;
      if (!verifierUnavailable(stdout)) { retried.push(r.trial_id); continue; }
      if (r.frontier?.rerun) { rerunHits.push(r.trial_id); continue; }
      trialIds.push(r.trial_id);
      byCell[r.cell] = (byCell[r.cell] ?? 0) + 1;
    }
  }
  const list = { rule: 'verifier/test-stdout.txt has no pytest summary line (' + PYTEST_SUMMARY.source + ') and matches ' + GITHUB_DOWNLOAD_FAILED.source + ' (amendment 6)', trial_ids: trialIds.sort(), by_cell: byCell, retried_and_graded: retried.sort(), rerun_hits: rerunHits.sort() };
  if (previous === null) return list;
  const before = new Set(previous);
  const fresh = list.trial_ids.filter((id) => !before.has(id));
  const newByCell: Record<string, number> = {};
  for (const id of fresh) { const cell = id.split('/')[1]!; newByCell[cell] = (newByCell[cell] ?? 0) + 1; }
  return { ...list, previous_not_found: previous.filter((id) => !list.trial_ids.includes(id)).sort(), new_trial_ids: fresh, new_by_cell: newByCell };
}

export function writeConverted(out: string, r: ConvertResult) {
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(r.manifest, null, 2) + '\n');
  writeFileSync(join(out, 'trials.jsonl'), r.records.map((t) => JSON.stringify(t)).join('\n') + (r.records.length ? '\n' : ''));
  writeFileSync(join(out, 'run-summary.json'), JSON.stringify(r.summary, null, 2) + '\n');
}

export const JOURNAL = 'trials.journal.jsonl';
export interface JournalRow { journaled_at: string; meter_total_usd: number; record: FrontierTrialRecord; shard?: { name: string; cells: string[] } }

function readTolerantJsonl<T>(file: string): { rows: T[]; torn: number } {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
  const rows: T[] = [];
  let torn = 0;
  lines.forEach((l, i) => {
    if (!l.trim()) return;
    try { rows.push(JSON.parse(l) as T); } catch { if (i < lines.length - 1) fail(file + ' line ' + (i + 1) + ' is not JSON'); torn++; }
  });
  return { rows, torn };
}

/** The journal's rows. A mirror copied while a row was being appended can end in a partial line, which is left out and
 *  counted; a bad line anywhere else is refused. */
export function readJournal(file: string): { rows: JournalRow[]; torn: number } {
  return readTolerantJsonl<JournalRow>(file);
}

/** Appends one row to <out>/trials.journal.jsonl for each finished Harbor trial of the shard that has no row yet and no
 *  record in <out>/trials.jsonl (an earlier stage's): the record convert would write, built from the trial's directory
 *  and capture while they are on this machine, and the meter's running total. A trial the usage log has not caught up
 *  with (unmetered_requests), or whose capture was cut at the size cap, is left for a later pass until it finished
 *  UPSTREAM_DEADLINE_MS ago. Returns the rows appended. */
export function journal(o: { prereg: string; out: string; shard: string; leaseRunId?: string }): number {
  const s = readShard(o);
  const file = join(o.out, JOURNAL);
  const previous = readJournal(file);
  if (previous.torn) fail(file + ' ends in incomplete JSON; restore a complete journal before appending');
  const have = new Set([...previous.rows.map((r) => r.record.trial_id), ...jsonl<{ trial_id: string }>(join(o.out, 'trials.jsonl')).map((r) => r.trial_id)]);
  const total = +s.usage.reduce((a, l) => a + (l.actual_usd ?? 0), 0).toFixed(6);
  const rows: JournalRow[] = [];
  for (const trial of s.mine) {
    const h = s.ranOf(trial);
    if (!h?.finished || have.has(trial.id)) continue;
    const record = recordOf(s, trial, h, o.leaseRunId);
    const settled = Date.now() - Date.parse(record.ended_at) > UPSTREAM_DEADLINE_MS;
    if (settled || !(record.frontier.unmetered_requests || readCapture(join(h.dir, 'proxy-capture', CAPTURE_FILE))?.truncated)) rows.push({ journaled_at: new Date().toISOString(), meter_total_usd: total, record, shard: { name: o.shard, cells: s.shard.cells } });
  }
  if (rows.length) {
    const boundary = previous.rows.length && readFileSync(file).at(-1) !== 10 ? '\n' : '';
    appendFileSync(file, boundary + rows.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
  }
  return rows.length;
}

/** Trial records from a shard's mirror alone (<replicate-to>/<shard>, or its results/ directory, or a packed frontier
 *  replica's <shard>/results.tar.zst or results.tar.gz, unpacked to a temporary directory first): one per journaled trial
 *  the mirror's trials.jsonl does not record, labelled recovered from the mirror, with no trial directory (the Harbor
 *  directory and its capture never leave the VM mid-run). Refused without an attestation, or with a counted one dated
 *  after a recovered trial started. */
export function recover(mirror: string): { records: FrontierTrialRecord[]; summary: Record<string, unknown> } {
  const packed = existsSync(join(mirror, 'results', JOURNAL)) || existsSync(join(mirror, JOURNAL)) ? undefined : ['zst', 'gz'].map((e) => join(mirror, 'results.tar.' + e)).find((p) => existsSync(p));
  if (!packed) return recoverFrom(mirror, mirror);
  const tmp = mkdtempSync(join(tmpdir(), 'he-recover-'));
  try {
    const x = spawnSync('tar', ['-C', tmp, packed.endsWith('.zst') ? '--zstd' : '-z', '-xf', packed], { encoding: 'utf8' });
    if (x.status !== 0) fail('could not unpack ' + packed + ': ' + (x.stderr || 'tar exited ' + x.status).trim());
    return recoverFrom(tmp, mirror);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function recoverFrom(dir: string, mirror: string): { records: FrontierTrialRecord[]; summary: Record<string, unknown> } {
  const res = existsSync(join(dir, 'results', JOURNAL)) ? join(dir, 'results') : dir;
  if (!existsSync(join(res, JOURNAL))) fail('no ' + JOURNAL + ' in ' + mirror + ' or its results/: nothing finished before the last mirror, or the shard ran a vm-run.sh without the journal');
  const att = readJson<ShardAttestation>(join(res, 'attestation.json')) ?? fail('no attestation.json in ' + res + '; records without one are not recovered');
  const { rows, torn } = readJournal(join(res, JOURNAL));
  const recordedRows = jsonl<FrontierTrialRecord>(join(res, 'trials.jsonl'));
  const recorded = new Set(recordedRows.map((r) => r.trial_id));
  const byId = new Map<string, JournalRow>();
  for (const r of rows) if (!recorded.has(r.record.trial_id) && !byId.has(r.record.trial_id)) byId.set(r.record.trial_id, r);
  const records: FrontierTrialRecord[] = [...byId.values()].map(({ record, journaled_at }) => ({ ...record, paths: {}, frontier: { ...record.frontier, recovered: { from: 'mirror' as const, journaled_at } } }));
  const late = records.find((r) => r.started_at && Date.parse(r.started_at) < Date.parse(att.attested_at));
  if (!att.uncounted && late) fail('the attestation (' + att.attested_at + ') is dated after a recovered trial started (' + late.started_at + ')');
  const { rows: usageRows, torn: usageTorn } = readTolerantJsonl<UsageLine>(join(res, 'proxy-usage.ndjson'));
  const usageUsd = usageRows.reduce((a, l) => a + (l.outcome === 'estimated' ? 0 : l.actual_usd ?? 0), 0);
  const recoveredUsd = records.reduce((a, r) => a + (r.usage?.usd ?? 0), 0);
  const scopePath = join(res, 'recovery-scope.json');
  const scope = existsSync(scopePath) ? readJson<RecoveryScope>(scopePath) ?? fail('invalid recovery-scope.json') : rows.at(-1)?.shard;
  const spend = recoverySpend(usageRows, recordedRows, records, att, scope);
  if (spend.debit) for (const r of records) r.frontier.recovered!.debit_id = spend.debit.id;
  return { records, summary: {
    mirror: resolve(mirror), recovered_at: new Date().toISOString(), preregistration_attestation: att,
    journal_rows: rows.length, journal_partial_lines: torn, usage_partial_lines: usageTorn, already_in_trials_jsonl: rows.filter((r) => recorded.has(r.record.trial_id)).length,
    recovered: records.length, pass: records.filter((r) => r.grade === 'pass').length,
    spend: { usage_log_usd: +usageUsd.toFixed(6), recovered_trials_usd: +recoveredUsd.toFixed(6), ...spend,
      last_journal_meter_total_usd: rows.at(-1)?.meter_total_usd ?? null },
  } };
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  const flag = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const need = (n: string) => flag(n) ?? fail(cmd + ' needs ' + n);
  try {
    if (cmd === 'attest') {
      const a = flag('--canary-spec') !== undefined ? attestCanary(need('--canary-spec'), resolve(need('--out'))) : attest(need('--prereg'), resolve(need('--out')), flag('--uncounted') ?? null);
      console.log(a.uncounted ? 'attestation: uncounted (' + a.reason + ')' + (a.canary ? ', canary spec sha256 ' + a.canary.spec_sha256 : '') : 'attestation: ' + a.preregistration + ' at ' + a.preregistration_commit.slice(0, 12) + ', runner ' + a.runner_commit.slice(0, 12) + ', on origin');
    } else if (cmd === 'convert') {
      const out = resolve(need('--out'));
      const r = convert({ prereg: need('--prereg'), out, shard: need('--shard'), leaseRunId: flag('--lease-run-id'), stage: flag('--stage'), geminiCliRoute: flag('--gemini-cli-route') as GeminiCliRoute | undefined });
      writeConverted(out, r);
      const by = (k: Termination) => r.records.filter((t) => t.termination === k).length;
      const infra = INFRA_CLASSES.map((k) => k + ' ' + r.records.filter((t) => t.frontier.infra_class === k).length).join(', ');
      console.log('to-trials: ' + r.records.length + ' of ' + r.summary.trials_planned + ' trial records (completed ' + by('completed') + ', harness_error ' + by('harness_error') + ', timeout ' + by('timeout') + ', model_error ' + by('model_error') + ', infra_error ' + by('infra_error') + '; pass ' + r.records.filter((t) => t.grade === 'pass').length + '); infra classes: ' + infra);
    } else if (cmd === 'journal') {
      const o = { prereg: need('--prereg'), out: resolve(need('--out')), shard: need('--shard'), leaseRunId: flag('--lease-run-id') };
      const every = Number(flag('--every') ?? 0);
      for (;;) {
        try { const n = journal(o); if (n) console.log('journal: ' + n + ' finished trial(s) added'); }
        catch (e) { if (!every) throw e; console.error((e as Error).message); }
        if (!every) break;
        await Bun.sleep(every * 1000);
      }
    } else if (cmd === 'recover') {
      const out = resolve(need('--out'));
      if (existsSync(join(out, 'trials.jsonl'))) fail(join(out, 'trials.jsonl') + ' exists; recover writes only into a directory without one');
      const r = recover(need('--mirror'));
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, 'recovery.json'), JSON.stringify(r.summary, null, 2) + '\n');
      writeFileSync(join(out, 'trials.jsonl'), r.records.map((t) => JSON.stringify(t) + '\n').join(''));
      console.log('recover: ' + r.records.length + ' trial record(s) recovered from the mirror (pass ' + r.summary.pass + '); ' + r.summary.already_in_trials_jsonl + ' already in its trials.jsonl; ' + r.summary.journal_partial_lines + ' partial line(s) left out');
    } else if (cmd === 'scan-verifier') {
      const dirs = argv.filter((a, i) => !a.startsWith('--') && !['--out', '--previous', '--rerun-out'].includes(argv[i - 1] ?? ''));
      if (!dirs.length) fail('scan-verifier needs at least one shard results directory');
      const prev = flag('--previous');
      const list = scanVerifier(dirs.map((d) => resolve(d)), prev ? (JSON.parse(readFileSync(resolve(prev), 'utf8')) as { trial_ids: string[] }).trial_ids : null);
      writeFileSync(resolve(need('--out')), JSON.stringify(list, null, 1) + '\n');
      if ('new_trial_ids' in list) writeFileSync(resolve(need('--rerun-out')), JSON.stringify({ rule: list.rule, previous: prev, trial_ids: list.new_trial_ids, by_cell: list.new_by_cell }, null, 1) + '\n');
      console.log('scan-verifier: ' + list.trial_ids.length + ' verifier_unavailable trial(s) in ' + dirs.length + ' results dir(s); ' + list.retried_and_graded.length + ' retried and graded; ' + list.rerun_hits.length + ' rerun record(s) hit' + ('new_trial_ids' in list ? '; ' + list.new_trial_ids.length + ' not in ' + prev + ', ' + list.previous_not_found.length + ' of its ids not found' : ''));
    } else fail('usage: to-trials.ts attest|convert|journal|recover|scan-verifier (see the header)');
  } catch (e) {
    if (e instanceof RunnerError) { console.error(e.message); process.exit(e.exit); }
    throw e;
  }
}
