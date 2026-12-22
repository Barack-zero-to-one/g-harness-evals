#!/usr/bin/env bun
// The D1 context audit: per trial, the largest agent-loop request against its cell's token budget, and the
// counters that show the arm's own part ran (the harness's own compaction on the plain arm, folds and unfold calls on the
// fold arm, cues and context_compact calls on the api arm). d1-analyze.ts reads its lines; --pilot-check is the R111 gate.
//
//   bun scripts/frontier-harbor/context-audit.ts --results <merged results dir> --spec <d1 spec.json> --out <audit.jsonl>
//       [--root <shard results dir> ...] [--pilot-check]
//
// --pilot-check also prints R139's Stage-0 lines (stage0 below) and fails when one fails.
//
// Inputs. <results>/trials.jsonl (to-trials.ts records), every proxy usage log under <results> (truncation-recovery.ts
// readUsageLines: proxy-usage.ndjson and merge-shards.ts's <shard>.proxy-usage.ndjson), and each record's Harbor trial
// directory (trial-dir.ts; --root adds shard results directories that hold run/jobs/ for recovered records). The spec is
// d1-analyze.ts's: every cell's arm, budget, model family and whether it is a descriptive pilot row. A trial whose
// agent/harness_settings.json has no context block, or one whose arm or budget differs from its spec cell, is refused
// (exit 2, naming the trial), so a mislabelled spec cannot misscore a budget.
//
// Request size. A request's input tokens are its usage line's input_tokens, the lines to-trials.ts usageOf sums into
// usage.input_tokens: the ledger's usageCost counts Anthropic input, cache-write and cache-read tokens, and OpenAI input
// tokens with their cached part inside, so it is the whole prompt the provider saw. Usage lines carry no tool list, so each
// line is matched to its captured body (<trial>/proxy-capture/proxy-requests.ndjson). The proxy stamps each usage line
// with capture_seq, the seq of the capture line it wrote for that request, and the audit joins on it: two overlapping
// requests can settle in either order, so time order alone can pair a summary call with an agent-loop body. Lines from a
// proxy without capture_seq pair in time order, one to one with the capture's lines. Either way a pairing holds only when
// the counts, routes and models agree (a capture cut at its size cap pairs the lines it holds only).
// A paired request is agent-loop when gstack-exposure.ts agentLoopRequests picks its body (on the cell model and declaring
// tools). A line that cannot be paired (no capture, a pairing that does not hold, or a line past a truncated capture) is
// agent-loop when it is on the cell model, and is counted in unpaired_requests.
// The budget binds agent-loop requests only. A paired agent-loop request over the budget makes the trial a budget breach
// (budget_breach true). When none is, the breach is "unknown" (d1-analyze.ts scores it as no breach and counts it) if an
// unpaired cell-model line is over the budget (it may be a compaction summary call), an agent-loop line has no
// input_tokens (a failed request, or one charged at its reservation; counted as unknown_input), the capture holds more
// agent-loop requests than the trial has agent-loop usage lines, or a trial whose task container was supplied has no
// agent-loop line at all. Otherwise budget_breach is false. max_non_loop_input_tokens is the largest request that is not
// agent-loop (summary and housekeeping calls); summary_max_input_tokens is the largest paired summary request.
//
// Captured bodies, read from the capture alone: tools counts the agent-loop requests that list unfold and context_compact
// (web-tools-check.ts offeredTools); placeholder_requests counts captured bodies of any kind that carry he-ctxapi's padding
// text "context_compact pending.", which must never reach a provider; summary requests are the captured requests that are
// not agent-loop, declare no tools and have a system or instructions text that says "summar". wire (null with no capture)
// is what reached the model: fold_digests counts agent-loop bodies carrying a fold digest ("[folded f"), cues those
// carrying the api cue ("[context budget: about "), loop_after_summary the agent-loop requests after the first summary
// request (null when none was captured).
//
// Part ran, from the trial's agent/ logs and its capture:
//   OpenClaw (every arm, harness_compaction): the largest of: the lines of agent/openclaw.txt that start with OpenClaw's
//     own "[agent/embedded] auto-compaction succeeded" (after an optional timestamp) (it logs that on its budget-pressure compaction as well as on
//     provider overflow, to stderr, which Harbor tees into that file), the largest compactionCount in an agentMeta block
//     of its --json result, and the captured summary requests. compaction_failed_lines counts the lines that start with
//     "[agent/embedded] auto-compaction failed". Only that file is read, so tool output the agent saw elsewhere (Harbor's
//     trajectory.json) cannot count. Every agent file is read only when it is a regular file: a link or a special file
//     the task left there is skipped.
//   Claude Code: compact_boundary events, as recognition.ts scanTrial reads them. Codex: the most lines of one log that are
//     a compacted record (type "compacted", or an event or item of type context_compacted).
//   fold (agent/he-context.jsonl, engine he-fold): compacts (OpenClaw's budget check asked the engine to compact), of
//     them fold_compacts (the engine folded) and fallbacks (handed to OpenClaw's own compaction), fallbacks_after_full_fold
//     (a fallback after a fold that folded something and left the messages within the room, which he-fold never does), folds
//     (fold events that folded at least one output), folded_total (the most), unfold calls found and not found.
//   api (engine he-ctxapi): cues, calls, applied, forces, model and runtime_fallback compacts, called = calls > 0.
//   foreign_engine_lines: he-context lines from another arm's engine (an arm that ran the wrong plugin).
//
// --pilot-check (R111) fails a cell, by name, when:
//   every cell: it has no trial, a trial whose task container was not supplied (infra_class setup_failed,
//     verifier_unavailable or workspace_git), a trial with another arm's engine lines, or a trial whose agent-loop
//     capture holds the api placeholder text;
//   descriptive cells (the Claude Code and Codex pilot rows): only the line above; their counters are printed;
//   every other cell: more than 10% of its trials are budget breaches, or more than 10% have an unknown breach status;
//   plain: no trial that hit the budget (crossed 85% of it, compacted, or breached or may have) compacted, or fewer than
//     half of those that compacted carried on (an agent-loop request after the first summary request, or, with no summary
//     request captured, a run that ended with termination completed);
//   fold: fewer than half of the trials that hit the budget (crossed 85%, had a compact event, or breached or may have)
//     folded an output that reached the model (a fold event and, when captured, an agent-loop request with a digest), the
//     cell's fallbacks outnumber its folds, a captured trial has an agent-loop request that does not list unfold, or no
//     trial was captured;
//   api: fewer than half of the trials that crossed 85% of the budget showed a cue that reached the model (a cue event
//     and, when captured, an agent-loop request with the cue), or a captured trial has an agent-loop request that does not
//     list context_compact, or no trial was captured.
// A cell where no trial hit the budget fails: its part was never tested. It prints counts only, never request bodies.
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { linesFor, reachedProvider, type FrontierTrialRecord, type UsageLine } from './to-trials.ts';
import { agentLoopRequests, readCapture, type CapturedRequest } from './gstack-exposure.ts';
import { CAPTURE_FILE } from '../../runner/proxy/capture.ts';
import { readUsageLines } from './truncation-recovery.ts';
import { trialDir } from './trial-dir.ts';
import { offeredTools } from './web-tools-check.ts';
import { scanTrial } from './recognition.ts';
import { isTimeoutRule, TIMEOUT_RULE_PROBLEM, trialValue, type TimeoutRule } from '../matrix-analysis.ts';
import type { TrialRecord } from '../../runner/contracts.ts';

export const AUDIT_SCHEMA = 'd1-context-audit/3';
export const ARMS = ['plain', 'fold', 'api'] as const;
export type Arm = (typeof ARMS)[number];
export const CUE_SHARE = 0.85;
export const MAX_BREACH_SHARE = 0.1;
export const MAX_UNKNOWN_SHARE = 0.1;
export const PLACEHOLDER = 'context_compact pending.';
export const FOLD_MARK = '[folded f';
export const CUE_MARK = '[context budget: about ';
export const SETUP_INFRA: ReadonlySet<string> = new Set(['setup_failed', 'verifier_unavailable', 'workspace_git']);
export const HE_LOG = 'he-context.jsonl';
export const OPENCLAW_LOG = 'openclaw.txt';
const ENGINE: Record<Arm, string | null> = { plain: null, fold: 'he-fold', api: 'he-ctxapi' };

export interface D1Cell { id: string; harness: string; model: string; arm: Arm; budget: number; descriptive?: boolean; attempts?: number }
export interface D1Spec { run_id: string; timeout_rule: TimeoutRule; seed: number; draws: number; models: Array<{ id: string; label: string; api_untested?: string }>; cells: D1Cell[]; order: string[] }

export interface FoldCounts { compacts: number; fold_compacts: number; fallbacks: number; fallbacks_after_full_fold: number; folds: number; fold_events: number; folded_total: number; unfold_found: number; unfold_not_found: number }
export interface ApiCounts { cues: number; calls: number; applied: number; forces: number; model_compacts: number; runtime_fallback: number; called: boolean }
export interface HarnessCompaction { compactions: number | null; auto_compaction_lines: number; compaction_count_meta: number; summary_requests: number; compaction_failed_lines: number; compact_boundary: number; codex_compacted: number }
export type Pairing = 'paired' | 'paired_truncated' | 'unpaired' | 'no_capture';
export type Breach = boolean | 'unknown';

export interface AuditRow {
  schema: typeof AUDIT_SCHEMA; trial_id: string; cell: string; harness: string; model: string; arm: Arm; budget: number; descriptive: boolean;
  task: string; attempt: number; termination: string; infra_class: string | null; trial_dir: boolean; pairing: Pairing;
  agent_loop_requests: number; other_requests: number; unpaired_requests: number; unknown_input: number;
  max_input_tokens: number | null; max_non_loop_input_tokens: number | null; over_budget: number; unpaired_over_budget: number;
  budget_breach: Breach; crossed_85: boolean; placeholder_requests: number; summary_max_input_tokens: number | null;
  wire: { fold_digests: number; cues: number; loop_after_summary: number | null } | null;
  tools: { requests: number; unfold: number; context_compact: number } | null;
  harness_compaction: HarnessCompaction; fold: FoldCounts | null; api: ApiCounts | null; foreign_engine_lines: number; value: 0 | 1 | null;
}

type Body = Record<string, unknown>;
const kind = (p: string) => { try { const s = lstatSync(p); return s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other'; } catch { return 'none'; } };
const files = (dir: string): string[] => kind(dir) !== 'dir' ? [] : readdirSync(dir).flatMap((n) => { const p = join(dir, n); const k = kind(p); return k === 'dir' ? files(p) : k === 'file' ? [p] : []; });
const readRegular = (p: string | null): string | null => (p !== null && kind(p) === 'file' ? readFileSync(p, 'utf8') : null);
const jsonLines = (text: string): any[] => text.split('\n').flatMap((l) => { if (!l.trim().startsWith('{')) return []; try { return [JSON.parse(l)]; } catch { return []; } });
const strings = (v: unknown): string => typeof v === 'string' ? v : Array.isArray(v) ? v.map(strings).join('\n')
  : v && typeof v === 'object' ? strings((v as { text?: unknown; content?: unknown }).text ?? (v as { content?: unknown }).content) : '';
const maxOf = (xs: number[]) => (xs.length ? Math.max(...xs) : null);
const tokensOf = (ls: UsageLine[]) => ls.flatMap((l) => (typeof l.input_tokens === 'number' && !(typeof l.status === 'number' && l.status >= 400) ? [l.input_tokens] : []));

/** The spec, checked for what the audit and the analysis read: unique cells, each with an arm, a budget and a listed model. */
export function loadSpec(path: string): D1Spec {
  const s = JSON.parse(readFileSync(path, 'utf8')) as D1Spec;
  const problems: string[] = [];
  if (typeof s.run_id !== 'string' || !s.run_id) problems.push('no run_id');
  if (!isTimeoutRule(s.timeout_rule)) problems.push(TIMEOUT_RULE_PROBLEM);
  if (!Number.isSafeInteger(s.seed)) problems.push('seed must be an integer');
  if (!Number.isSafeInteger(s.draws) || s.draws < 1000) problems.push('draws must be an integer of at least 1000');
  if (!Array.isArray(s.models) || !s.models.length) problems.push('no models');
  for (const m of s.models ?? []) if (m.api_untested !== undefined && !(typeof m.api_untested === 'string' && m.api_untested.trim())) problems.push('model ' + m.id + ' has an api_untested that is not a reason');
  if (!Array.isArray(s.order) || !s.order.every((u) => /^.+\/a\d+$/.test(u))) problems.push('order must list the preregistered units as <task>/a<attempt>');
  const seen = new Set<string>();
  for (const c of s.cells ?? []) {
    if (seen.has(c.id)) problems.push('cell ' + c.id + ' listed twice');
    seen.add(c.id);
    if (!ARMS.includes(c.arm)) problems.push('cell ' + c.id + ' has arm ' + c.arm + ', not one of ' + ARMS.join(', '));
    if (!(Number.isSafeInteger(c.budget) && c.budget > 0)) problems.push('cell ' + c.id + ' has no positive integer budget');
    if (!s.models?.some((m) => m.id === c.model)) problems.push('cell ' + c.id + ' names model ' + c.model + ', not in models');
    if (c.attempts !== undefined && !(Number.isSafeInteger(c.attempts) && c.attempts > 0)) problems.push('cell ' + c.id + ' has attempts that is not a positive integer');
  }
  if (!seen.size) problems.push('no cells');
  if (problems.length) throw new Error('spec ' + path + ': ' + problems.join('; '));
  return s;
}

/** A trial's usage lines that reached a provider, split into agent-loop and other by pairing them with its capture;
 *  paired holds the lines that were paired with a captured body. */
export function requestSizes(lines: UsageLine[], capture: ReturnType<typeof readCapture>, cellModel: string, seqs: number[] | null = null) {
  const reached = lines.filter(reachedProvider).map((l, i) => ({ l, i })).sort((a, b) => (a.l.at < b.l.at ? -1 : a.l.at > b.l.at ? 1 : a.i - b.i)).map((x) => x.l);
  const name = cellModel.split(':').slice(1).join(':');
  const onModel = (l: UsageLine) => l.model === name || l.model === 'google/' + name;
  const fallback = (pairing: Pairing) => ({ pairing, loop: reached.filter(onModel), other: reached.filter((l) => !onModel(l)), paired: new Set<UsageLine>(), summary: [] as UsageLine[] });
  if (!capture) return fallback('no_capture');
  const n = capture.requests.length;
  if (capture.truncated ? reached.length < n : reached.length !== n) return fallback('unpaired');
  let pairs: Array<CapturedRequest | null>;
  if (reached.some((l) => typeof l.capture_seq === 'number')) {
    const numbered = reached.filter((l) => typeof l.capture_seq === 'number');
    if (!seqs || seqs.length !== n || (numbered.length < reached.length && !capture.truncated)) return fallback('unpaired');
    if (new Set(numbered.map((l) => l.capture_seq)).size !== numbered.length) return fallback('unpaired');
    const bySeq = new Map(seqs.map((s, i) => [s, capture.requests[i]!]));
    pairs = reached.map((l) => (typeof l.capture_seq === 'number' ? bySeq.get(l.capture_seq) ?? null : null));
    if (pairs.filter((c) => c !== null).length !== n || numbered.length !== n) return fallback('unpaired');
  } else pairs = reached.map((_, i) => (i < n ? capture.requests[i]! : null));
  for (const [i, c] of pairs.entries()) {
    if (c === null) continue;
    const l = reached[i]!;
    if (c.route !== undefined && c.route !== l.route) return fallback('unpaired');
    const m = c.body?.model;
    if (typeof m === 'string' && typeof l.model === 'string' && m !== l.model && !m.endsWith('/' + l.model) && !l.model.endsWith('/' + m)) return fallback('unpaired');
  }
  const loopSet = new Set<unknown>(agentLoopRequests(capture.requests, cellModel).map((r) => r.body));
  const out = { pairing: (capture.truncated ? 'paired_truncated' : 'paired') as Pairing, loop: [] as UsageLine[], other: [] as UsageLine[], paired: new Set<UsageLine>(reached.filter((_, i) => pairs[i] !== null)) };
  const summary: UsageLine[] = [];
  reached.forEach((l, i) => {
    const c = pairs[i]!;
    const b = c ? c.body : null;
    const loop = c ? b !== null && loopSet.has(b) : onModel(l);
    (loop ? out.loop : out.other).push(l);
    if (!loop && b && isSummaryRequest(b as Body)) summary.push(l);
  });
  return { ...out, summary };
}

/** The seq of every request line of a capture file, in readCapture's order (truncation markers and a half-written last
 *  line are not requests), so seqs[i] is capture.requests[i]'s; null when there is no file or a line has no seq. */
export function captureSeqs(file: string): number[] | null {
  const text = readRegular(file);
  if (text === null) return null;
  const lines = text.split('\n').filter((l) => l.trim());
  const seqs: number[] = [];
  for (const [i, raw] of lines.entries()) {
    let e: { seq?: unknown; truncated?: boolean };
    try { e = JSON.parse(raw); } catch { if (i < lines.length - 1) return null; continue; }
    if (e.truncated) continue;
    if (typeof e.seq !== 'number') return null;
    seqs.push(e.seq);
  }
  return seqs;
}

/** The budget breach status: a paired agent-loop request over the budget is a breach. Otherwise the status is unknown when
 *  an unpaired cell-model line is over it (it may be a summary call), an agent-loop line has no input_tokens (a failed
 *  request, or one charged at its reservation) or was refused with a 4xx other than 429 (the proxy's zero for an unbilled
 *  provider error is not a size; a 429 or 5xx is retried), the capture holds more agent-loop requests than there are agent-loop usage
 *  lines, or a trial that ran its agent has no agent-loop line at all. Only then is there none. */
export function breachOf(sizes: ReturnType<typeof requestSizes>, budget: number, o: { ranAgent?: boolean; capturedLoop?: number } = {}): { over: number; unpairedOver: number; missing: number; breach: Breach } {
  const overIn = (ls: UsageLine[]) => tokensOf(ls).filter((t) => t > budget).length;
  const over = overIn(sizes.loop.filter((l) => sizes.paired.has(l))), unpairedOver = overIn(sizes.loop.filter((l) => !sizes.paired.has(l)));
  const missing = sizes.loop.filter((l) => !tokensOf([l]).length && !(l.status === 429 || (typeof l.status === 'number' && l.status >= 500))).length;
  const unseen = (o.capturedLoop ?? 0) > sizes.loop.length || ((o.ranAgent ?? true) && sizes.loop.length === 0);
  return { over, unpairedOver, missing, breach: over > 0 ? true : unpairedOver > 0 || missing > 0 || unseen ? 'unknown' : false };
}

/** A captured request that reads as a compaction summary call: no tools, and a system or instructions text about a summary. */
export function isSummaryRequest(body: Body): boolean {
  if (offeredTools(body).length) return false;
  const msgs = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: unknown }> : [];
  const sys = [strings(body.system), strings(body.instructions), strings((body.systemInstruction as { parts?: unknown } | undefined)?.parts),
    ...msgs.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => strings(m.content))].join('\n');
  return /summar/i.test(sys);
}

/** The harness's own compactions, from its agent logs (and, for OpenClaw, its captured summary requests). */
export function harnessCompaction(harness: string, dir: string | null, summaryRequests: number): HarnessCompaction {
  const out: HarnessCompaction = { compactions: null, auto_compaction_lines: 0, compaction_count_meta: 0, summary_requests: summaryRequests, compaction_failed_lines: 0, compact_boundary: 0, codex_compacted: 0 };
  if (harness === 'openclaw') {
    const text = readRegular(dir ? join(dir, 'agent', OPENCLAW_LOG) : null) ?? '';
    const lines = text.split('\n');
    out.auto_compaction_lines = lines.filter((l) => /^(?:\S+\s+)?\[agent\/embedded\] auto-compaction succeeded\b/.test(l)).length;
    out.compaction_failed_lines = lines.filter((l) => /^(?:\S+\s+)?\[agent\/embedded\] auto-compaction failed\b/.test(l)).length;
    for (const m of text.matchAll(/"agentMeta"\s*:\s*\{/g)) {
      let depth = 1, str = false, esc = false, i = m.index! + m[0].length;
      for (; i < text.length && depth; i++) {
        const ch = text[i];
        if (str) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') str = false; }
        else if (ch === '"') str = true;
        else if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') depth--;
      }
      try { const n = JSON.parse(text.slice(m.index! + m[0].length - 1, i)).compactionCount; if (Number.isSafeInteger(n)) out.compaction_count_meta = Math.max(out.compaction_count_meta, n); } catch {}
    }
  }
  if (harness === 'codex') for (const f of dir ? files(join(dir, 'agent')).filter((f) => !f.endsWith(HE_LOG)) : []) {
    out.codex_compacted = Math.max(out.codex_compacted, jsonLines(readFileSync(f, 'utf8')).filter((e) => e?.type === 'compacted' || [e?.type, e?.payload?.type, e?.msg?.type, e?.item?.type].includes('context_compacted')).length);
  }
  if (harness === 'claude-code' && dir) { const s = scanTrial(dir); out.compact_boundary = s.compactions.length + s.unreadable_compactions; }
  out.compactions = harness === 'openclaw' ? Math.max(out.auto_compaction_lines, out.compaction_count_meta, out.summary_requests)
    : harness === 'claude-code' ? out.compact_boundary : harness === 'codex' ? out.codex_compacted : null;
  return out;
}

/** The he-context.jsonl counters of one trial for its arm's engine, and how many lines another arm's engine wrote. */
export function engineCounts(arm: Arm, dir: string | null): { fold: FoldCounts | null; api: ApiCounts | null; foreign: number } {
  const events = jsonLines(readRegular(dir ? join(dir, 'agent', HE_LOG) : null) ?? '');
  const own = events.filter((e) => e?.engine === ENGINE[arm]);
  const foreign = events.filter((e) => typeof e?.engine === 'string' && e.engine !== ENGINE[arm]).length;
  const ev = (name: string) => own.filter((e) => e.ev === name);
  if (arm === 'fold') {
    const folds = ev('fold'), unfolds = ev('unfold'), compacts = ev('compact');
    let lastFold: any = null, afterFull = 0;
    for (const e of own) { if (e.ev === 'fold') lastFold = e; else if (e.ev === 'compact' && e.path === 'runtime_fallback' && lastFold && lastFold.over_room === false && Number(lastFold.folded_now) > 0) afterFull++; }
    return { foreign, api: null, fold: { compacts: compacts.length, fold_compacts: compacts.filter((e) => e.path === 'fold').length, fallbacks: compacts.filter((e) => e.path === 'runtime_fallback').length, fallbacks_after_full_fold: afterFull, folds: folds.filter((e) => Number(e.folded_now) > 0).length, fold_events: folds.length,
      folded_total: folds.reduce((m, e) => Math.max(m, Number(e.folded_total) || 0), 0), unfold_found: unfolds.filter((e) => e.found === true).length, unfold_not_found: unfolds.filter((e) => e.found !== true).length } };
  }
  if (arm === 'api') {
    const compacts = ev('compact'), calls = ev('call').length;
    return { foreign, fold: null, api: { cues: ev('cue').length, calls, applied: ev('applied').length, forces: ev('force').length,
      model_compacts: compacts.filter((e) => e.path === 'model').length, runtime_fallback: compacts.filter((e) => e.path === 'runtime_fallback').length, called: calls > 0 } };
  }
  return { foreign, fold: null, api: null };
}

/** Refuses a trial whose harness_settings.json context block is missing or names another arm or budget than its cell, and
 *  one with no harness_settings.json at all unless setup failed before it was written. */
function checkContext(trialId: string, dir: string | null, cell: D1Cell, infra: string | null) {
  const file = dir ? join(dir, 'agent', 'harness_settings.json') : null;
  const text = readRegular(file);
  if (text === null) {
    if (infra !== null && SETUP_INFRA.has(infra)) return;
    throw new Error(trialId + ': no ' + (dir ? 'agent/harness_settings.json in its trial directory' : 'trial directory (pass --root for recovered records)') + ', so its context arm and budget cannot be checked');
  }
  const ctx = (JSON.parse(text) as { context?: { arm?: unknown; budget?: unknown } | null }).context;
  if (!ctx) throw new Error(trialId + ': harness_settings.json has no context block, but its spec cell ' + cell.id + ' is ' + cell.arm + ' at ' + cell.budget);
  if (ctx.arm !== cell.arm || ctx.budget !== cell.budget) throw new Error(trialId + ': harness_settings.json context is ' + ctx.arm + ' at ' + ctx.budget + ', but its spec cell ' + cell.id + ' is ' + cell.arm + ' at ' + cell.budget);
}

const attemptOf = (r: FrontierTrialRecord) => r.frontier?.attempt ?? Number(/\/[ar](\d+)$/.exec(r.trial_id)?.[1] ?? NaN);

/** One audit row per trial record of <results>/trials.jsonl. */
export function auditTrials(results: string, spec: D1Spec, roots: string[] = []): AuditRow[] {
  const records = readFileSync(join(results, 'trials.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as FrontierTrialRecord);
  const unknown = [...new Set(records.filter((r) => !spec.cells.some((c) => c.id === r.cell)).map((r) => r.cell))];
  if (unknown.length) throw new Error('trials.jsonl has cells the spec does not list: ' + unknown.join(', '));
  const byKey = new Map<string, UsageLine[]>();
  for (const l of readUsageLines(results)) byKey.set(l.key, [...(byKey.get(l.key) ?? []), l]);
  return records.map((r): AuditRow => {
    const cell = spec.cells.find((c) => c.id === r.cell)!;
    const dir = trialDir(r, results, roots).dir;
    checkContext(r.trial_id, dir, cell, r.frontier?.infra_class ?? null);
    const name = r.frontier?.harbor_trial ?? '';
    const lines = linesFor([...(byKey.get(name) ?? []), ...(byKey.get('slot:' + name) ?? [])], name);
    const captureFile = dir ? join(dir, 'proxy-capture', CAPTURE_FILE) : null;
    const capture = captureFile ? readCapture(captureFile) : null;
    const sizes = requestSizes(lines, capture, r.model, captureFile ? captureSeqs(captureFile) : null);
    const loopBodies = capture ? agentLoopRequests(capture.requests, r.model).map((x) => x.body as Body) : [];
    const loopSet = new Set<unknown>(loopBodies);
    const infra = r.frontier?.infra_class ?? null;
    const b = breachOf(sizes, cell.budget, { ranAgent: infra === null || !SETUP_INFRA.has(infra), capturedLoop: loopBodies.length });
    const max = maxOf(tokensOf(sizes.loop));
    const has = (x: Body, mark: string) => JSON.stringify(x).includes(mark);
    const ordered = (capture?.requests ?? []).flatMap((c) => (c.body ? [c.body as Body] : []));
    const firstSummary = ordered.findIndex((x) => !loopSet.has(x) && isSummaryRequest(x));
    const wire = capture ? { fold_digests: loopBodies.filter((x) => has(x, FOLD_MARK)).length, cues: loopBodies.filter((x) => has(x, CUE_MARK)).length,
      loop_after_summary: firstSummary < 0 ? null : ordered.slice(firstSummary + 1).filter((x) => loopSet.has(x)).length } : null;
    const otherBodies = (capture?.requests ?? []).flatMap((c) => (c.body && !loopSet.has(c.body) ? [c.body as Body] : []));
    const listed = (tool: string) => loopBodies.filter((x) => offeredTools(x).some((t) => t.name === tool)).length;
    const engines = engineCounts(cell.arm, dir);
    return {
      schema: AUDIT_SCHEMA, trial_id: r.trial_id, cell: r.cell, harness: cell.harness, model: cell.model, arm: cell.arm, budget: cell.budget, descriptive: cell.descriptive === true,
      task: r.task, attempt: attemptOf(r), termination: r.termination, infra_class: infra, trial_dir: dir !== null, pairing: sizes.pairing,
      agent_loop_requests: sizes.loop.length, other_requests: sizes.other.length, unpaired_requests: sizes.loop.length + sizes.other.length - sizes.paired.size,
      unknown_input: sizes.loop.length - tokensOf(sizes.loop).length,
      max_input_tokens: max, max_non_loop_input_tokens: maxOf(tokensOf(sizes.other)), over_budget: b.over, unpaired_over_budget: b.unpairedOver,
      budget_breach: b.breach, crossed_85: max !== null && max >= CUE_SHARE * cell.budget,
      placeholder_requests: ordered.filter((x) => has(x, PLACEHOLDER)).length, summary_max_input_tokens: maxOf(tokensOf(sizes.summary)), wire,
      tools: loopBodies.length ? { requests: loopBodies.length, unfold: listed('unfold'), context_compact: listed('context_compact') } : null,
      harness_compaction: harnessCompaction(cell.harness, dir, otherBodies.filter(isSummaryRequest).length),
      fold: engines.fold, api: engines.api, foreign_engine_lines: engines.foreign, value: trialValue(r as unknown as TrialRecord, spec.timeout_rule),
    };
  });
}

/** A fold that reached the model: a fold event, and, when the trial was captured, an agent-loop request carrying a digest. */
export const foldedVisibly = (r: AuditRow) => (r.fold?.folds ?? 0) > 0 && (r.wire === null || r.wire === undefined || r.wire.fold_digests > 0);
/** A cue that reached the model: a cue event, and, when the trial was captured, an agent-loop request carrying the cue. */
export const cuedVisibly = (r: AuditRow) => (r.api?.cues ?? 0) > 0 && (r.wire === null || r.wire === undefined || r.wire.cues > 0);
/** A plain trial that carried on after compacting: an agent-loop request after the first captured summary request, or,
 *  when no summary request was captured, a run that ended on its own (termination completed). */
export const carriedOn = (r: AuditRow) => (r.wire?.loop_after_summary ?? null) !== null ? r.wire!.loop_after_summary! > 0 : r.termination === 'completed';

export interface CellGate { cell: string; arm: Arm; budget: number; descriptive: boolean; ok: boolean; reasons: string[]; counts: Record<string, number> }

/** The R111 pilot gate of every spec cell, from its audit rows. */
export function pilotGates(rows: AuditRow[], spec: D1Spec): CellGate[] {
  return spec.cells.map((c) => {
    const rs = rows.filter((r) => r.cell === c.id);
    const reasons: string[] = [];
    const compacted = (r: AuditRow) => (r.harness_compaction.compactions ?? 0) > 0;
    const near = (r: AuditRow) => r.budget_breach !== false;
    const setup = rs.filter((r) => r.infra_class !== null && SETUP_INFRA.has(r.infra_class)).length;
    const foreign = rs.filter((r) => r.foreign_engine_lines > 0).length;
    const placeholder = rs.filter((r) => r.placeholder_requests > 0).length;
    const breaches = rs.filter((r) => r.budget_breach === true).length;
    const unknown = rs.filter((r) => r.budget_breach === 'unknown').length;
    const captured = rs.filter((r) => r.tools !== null);
    const counts: Record<string, number> = { trials: rs.length, setup_infra: setup, breaches, breach_unknown: unknown, crossed_85: rs.filter((r) => r.crossed_85).length,
      captured: captured.length, placeholder_trials: placeholder, foreign_engine_trials: foreign };
    if (!rs.length) reasons.push('no trial');
    if (setup) reasons.push(setup + ' trial(s) whose task container was not supplied (' + [...SETUP_INFRA].join(', ') + ')');
    if (foreign) reasons.push(foreign + " trial(s) with another arm's engine lines");
    if (placeholder) reasons.push(placeholder + ' trial(s) sent the api placeholder text "' + PLACEHOLDER + '" to the provider');
    const listedEverywhere = (tool: 'unfold' | 'context_compact') => {
      if (!captured.length) { reasons.push('no trial has a captured agent-loop request, so the ' + tool + ' tool list is not shown'); return; }
      const missing = captured.filter((r) => r.tools![tool] < r.tools!.requests).length;
      counts[tool + '_missing_trials'] = missing;
      if (missing) reasons.push(missing + ' trial(s) with an agent-loop request that does not list ' + tool);
    };
    if (c.descriptive) {
      counts.compacted = rs.filter(compacted).length;
      return { cell: c.id, arm: c.arm, budget: c.budget, descriptive: true, ok: reasons.length === 0, reasons, counts };
    }
    if (breaches > MAX_BREACH_SHARE * rs.length) reasons.push(breaches + ' of ' + rs.length + ' trials are budget breaches (over ' + 100 * MAX_BREACH_SHARE + '%)');
    if (unknown > MAX_UNKNOWN_SHARE * rs.length) reasons.push(unknown + ' of ' + rs.length + ' trials have an unknown breach status (over ' + 100 * MAX_UNKNOWN_SHARE + '%): an unpaired request over the budget, a request with no token count, or a request with no usage line');
    if (c.arm === 'plain') {
      const hit = rs.filter((r) => r.crossed_85 || compacted(r) || near(r));
      const n = hit.filter(compacted).length;
      const on = hit.filter((r) => compacted(r) && carriedOn(r)).length;
      Object.assign(counts, { hit_budget: hit.length, compacted: n, carried_on: on });
      if (!hit.length) reasons.push('no trial hit the budget, so compaction was never tested');
      else if (!n) reasons.push('none of the ' + hit.length + ' trial(s) that hit the budget compacted');
      else if (on * 2 < n) reasons.push('only ' + on + ' of the ' + n + ' trial(s) that compacted carried on afterwards (an agent-loop request after the summary request, or, with none captured, a completed run)');
    } else if (c.arm === 'fold') {
      const hit = rs.filter((r) => r.crossed_85 || (r.fold?.compacts ?? 0) > 0 || near(r));
      const n = hit.filter(foldedVisibly).length;
      const foldCompacts = rs.reduce((s, r) => s + (r.fold?.fold_compacts ?? 0), 0), fallbacks = rs.reduce((s, r) => s + (r.fold?.fallbacks ?? 0), 0);
      Object.assign(counts, { hit_budget: hit.length, folded: n, fold_compacts: foldCompacts, fallbacks, fallbacks_after_full_fold: rs.reduce((s, r) => s + (r.fold?.fallbacks_after_full_fold ?? 0), 0),
        fallback_trials: rs.filter((r) => (r.fold?.fallbacks ?? 0) > 0).length, unfold_found: rs.reduce((s, r) => s + (r.fold?.unfold_found ?? 0), 0), unfold_not_found: rs.reduce((s, r) => s + (r.fold?.unfold_not_found ?? 0), 0) });
      if (!hit.length) reasons.push('no trial hit the budget, so folding was never tested');
      else if (n * 2 < hit.length) reasons.push('only ' + n + ' of the ' + hit.length + ' trial(s) that hit the budget folded an output that reached the model');
      if (fallbacks > foldCompacts) reasons.push('OpenClaw\'s own compaction ran more often than folding (' + fallbacks + ' fallbacks, ' + foldCompacts + ' folds asked for)');
      listedEverywhere('unfold');
    } else {
      const crossed = rs.filter((r) => r.crossed_85);
      const n = crossed.filter(cuedVisibly).length;
      Object.assign(counts, { cued: n, called: rs.filter((r) => r.api?.called).length, runtime_fallback: rs.reduce((s, r) => s + (r.api?.runtime_fallback ?? 0), 0) });
      if (!crossed.length) reasons.push('no trial crossed ' + 100 * CUE_SHARE + '% of the budget, so the cue was never tested');
      else if (n * 2 < crossed.length) reasons.push('only ' + n + ' of the ' + crossed.length + ' trial(s) that crossed ' + 100 * CUE_SHARE + '% showed a cue that reached the model');
      listedEverywhere('context_compact');
    }
    return { cell: c.id, arm: c.arm, budget: c.budget, descriptive: false, ok: reasons.length === 0, reasons, counts };
  });
}

export const STAGE0_ACTIVATION = 0.5;
export const STAGE0_CEILING = 0.75;
export interface Stage0Line { line: string; ok: boolean | null; n: number; k: number; share: number | null }

/** R139's Stage-0 check on the pilot rows, per budget: the fold arm folds unforced (OpenClaw's own budget check asked it to)
 *  in at least half its trials, and the plain arm's pass rate on scored trials is below the 75% ceiling. The api arm's call
 *  rate is the question itself, so it is reported per model family and gated on nothing. Descriptive cells are left out. */
export function stage0(rows: AuditRow[]): Stage0Line[] {
  const out: Stage0Line[] = [];
  const rs = rows.filter((r) => !r.descriptive && (r.infra_class === null || !SETUP_INFRA.has(r.infra_class)));
  const line = (name: string, n: number, k: number, ok: ((s: number) => boolean) | null) => { const share = n ? k / n : null; out.push({ line: name, n, k, share, ok: ok === null ? null : share === null ? false : ok(share) }); };
  for (const b of [...new Set(rs.map((r) => r.budget))].sort((x, y) => x - y)) {
    const fold = rs.filter((r) => r.arm === 'fold' && r.budget === b);
    line('fold folded at ' + b, fold.length, fold.filter(foldedVisibly).length, (s) => s >= STAGE0_ACTIVATION);
    const plain = rs.filter((r) => r.arm === 'plain' && r.budget === b && r.value !== null);
    line('plain pass rate at ' + b, plain.length, plain.filter((r) => r.value === 1).length, (s) => s < STAGE0_CEILING);
  }
  for (const m of [...new Set(rs.map((r) => r.model))].sort()) {
    const api = rs.filter((r) => r.arm === 'api' && r.model === m);
    line('api call rate, ' + m + ' (reported, not gated)', api.length, api.filter((r) => r.api?.called).length, null);
  }
  return out;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const results = flag('--results'), specPath = flag('--spec'), out = flag('--out');
  if (!results || !specPath || !out) { console.error('usage: bun scripts/frontier-harbor/context-audit.ts --results <dir> --spec <spec.json> --out <audit.jsonl> [--root <dir> ...] [--pilot-check]'); process.exit(2); }
  const roots = argv.flatMap((a, i) => (a === '--root' ? [resolve(argv[i + 1]!)] : []));
  let spec: D1Spec, rows: AuditRow[];
  try { spec = loadSpec(resolve(specPath)); rows = auditTrials(resolve(results), spec, roots); }
  catch (e) { console.error('context-audit: ' + (e as Error).message); process.exit(2); }
  writeFileSync(resolve(out), rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  console.log('context-audit: ' + rows.length + ' trial(s), ' + rows.filter((r) => r.budget_breach === true).length + ' budget breach(es), ' + rows.filter((r) => r.budget_breach === 'unknown').length + ' with an unknown breach status, ' + rows.filter((r) => r.unpaired_requests > 0).length + ' with unpaired requests');
  if (argv.includes('--pilot-check')) {
    const gates = pilotGates(rows, spec);
    for (const g of gates) console.log((g.ok ? 'PASS ' : 'FAIL ') + g.cell + ' (' + g.arm + ', ' + g.budget + (g.descriptive ? ', descriptive' : '') + '): ' + Object.entries(g.counts).map(([k, v]) => k + '=' + v).join(' ') + (g.ok ? '' : '; ' + g.reasons.join('; ')));
    const s0 = stage0(rows);
    for (const l of s0) console.log('STAGE0 ' + (l.ok === null ? 'INFO' : l.ok ? 'PASS' : 'FAIL') + ' ' + l.line + ': ' + l.k + ' of ' + l.n + (l.share === null ? '' : ' (' + Math.round(100 * l.share) + '%)'));
    const failed = gates.filter((g) => !g.ok);
    const s0failed = s0.filter((l) => l.ok === false);
    if (s0failed.length) console.log('stage0: ' + s0failed.length + ' line(s) fail R139: ' + s0failed.map((l) => l.line).join('; '));
    if (failed.length) console.log('pilot-check: ' + failed.length + ' cell(s) fail R111: ' + failed.map((g) => g.cell).join(', '));
    if (failed.length || s0failed.length) process.exit(1);
    console.log('pilot-check: every cell passes R111, and the Stage-0 lines pass R139');
  }
}
