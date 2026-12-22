// Amendment 6 of frontier-shootout-2026-11: Hermes's thinking-only truncation recovery, applied at analysis time.
//
// to-trials.ts classes a trial infra_class effort_mismatch when any agent-loop request did not send the preregistered
// effort. Hermes v0.23.1 (commit 3b421578588243f920886e6fe79a6faa87ea026e, NousResearch/hermes-agent#100891) lowers
// reasoning on purpose after a cut answer in one way: when an answer ends at the output cap (finish reason length, or a
// Responses status incomplete for max_output_tokens) and Hermes kept no visible text and no tool call from it, it sets
// agent._ephemeral_reasoning_off for exactly the next request (agent/turn_truncation.py, _continue_text and
// continue_codex_incomplete; consumed in agent/chat_completion_helpers.py _reasoning_config_for_wire). On Google's
// Gemini API that request goes out at thinkingLevel low with includeThoughts false. Nothing else in Hermes lowers
// reasoning right after a cut answer: the other paths (a route that rejected the level or a disable with a 400, the
// voice route) follow an error or a setting.
//
// The rule (amendment 6): an effort_mismatch trial of a Hermes cell is scored as its graded outcome, tagged
// TRUNCATION_RECOVERY_TAG, when every lowered agent-loop request directly follows an agent-loop answer that ended at the
// output cap (TRUNCATED). The evidence is the proxy's per-request usage lines (finish_reason and the effort fields), which
// every shard keeps. Where the trial's request capture is kept (trials/<cell>/<task>/a<n>/harbor/proxy-capture/, or Harbor's
// own run/jobs/<job>/<trial>/proxy-capture/ for a shard whose records to-trials.ts recover rebuilt), each
// lowered request must also have Hermes's own recovery shape (recoveryShape): its last turn ends in Hermes's continuation
// nudge (a Responses body may instead be Hermes's bare first retry), and no visible model text from the cut answer is
// replayed before a nudge-only last turn. Gemini's placeholder turn "[The previous response was interrupted before it
// completed.]" is Hermes's, not text the model wrote. Every other effort_mismatch stays infra exactly as before. Response
// bodies are not kept anywhere, so the rule follows Hermes's recovery path, not a token count.
//
// "Scored as its graded outcome" means the trial is classed as to-trials.ts infraClass would class it with the effort check
// left out: a timeout is a timeout with its verifier grade, an exception a harness_error, and a trial that also met a later
// infra class (a 429 that stopped the harness, verifier_unavailable) keeps that class. trials.jsonl is never edited:
// analyze.ts builds both views from it.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { PredicateResult, Termination, TrialRecord } from '../../runner/contracts.ts';
import { CAPTURE_FILE } from '../../runner/proxy/capture.ts';
import { effortFields } from '../../runner/proxy/effort.ts';
import { agentLoopRequests, readCapture } from './gstack-exposure.ts';
import { trialDir } from './trial-dir.ts';
import { infraClass, reachedProvider, sentPreregistered, verifierUnavailable, type FrontierTrialRecord, type HarborTrial, type InfraClass, type UsageLine } from './to-trials.ts';
import { analyzeFrontier, type FrontierAnalysis, type FrontierInput, type FrontierSpec } from './analyze.ts';
import { EXCLUDED } from '../matrix-analysis.ts';

export const TRUNCATION_RECOVERY_TAG = 'harness lowered effort after thinking-only truncation';
/** An answer cut at the per-request output cap, as the proxy records it (stops.ts finishReason): Gemini MAX_TOKENS, Chat
 *  Completions length, Anthropic max_tokens, a Responses answer incomplete for max_output_tokens or length. */
export const TRUNCATED = /^(?:MAX_TOKENS|length|max_tokens|incomplete:(?:max_output_tokens|length))$/i;
/** Hermes v0.23.1's continuation nudges after an output-cap cut, verbatim (agent/conversation_loop.py). */
export const HERMES_LENGTH_NUDGE = '[System: Your previous response was truncated by the output length limit. Continue exactly where you left off. Do not restart or repeat prior text. Finish the answer directly.]';
export const HERMES_CODEX_NUDGE = '[System: Your previous response contained only internal reasoning and never produced a visible answer or tool call. Do not keep thinking. Produce your final answer as plain text now (or make the tool call you were planning).]';
/** Hermes v0.23.1's Gemini placeholder model turn (agent/gemini_native_adapter.py), put between a tool-result turn and a
 *  user text turn. */
export const GEMINI_PLACEHOLDER = '[The previous response was interrupted before it completed.]';
const NUDGES = new Set([HERMES_LENGTH_NUDGE, HERMES_CODEX_NUDGE]);

export interface RecoveryCheck {
  trial_id: string; cell: string; matched: boolean; reason: string;
  /** usage: the proxy's usage lines alone; usage+capture: the usage lines and the kept request bodies. */
  evidence: 'usage' | 'usage+capture' | null;
  /** Where the capture was read: the record's trials/<cell>/<task>/a<n>/harbor/ copy, or Harbor's own trial directory
   *  run/jobs/<harbor_job>/<harbor_trial>/ (a shard whose records to-trials.ts recover rebuilt, with paths {}); null with none. */
  capture_from?: 'trials' | 'run/jobs' | null;
  /** Why no capture was used: no trial directory (trial-dir.ts) or none in it. */
  capture_note?: string;
  lowered: Array<{ at: string; sent: string; after_finish: string | null; after_output_tokens: number | null; after_reasoning_tokens: number | null }>;
}

type Body = Record<string, any>;
const textOf = (p: any): string | null => (typeof p === 'string' ? p : p && typeof p.text === 'string' && p.thought !== true && (p.type === undefined || p.type === 'text' || p.type === 'input_text' || p.type === 'output_text') ? p.text : null);
const partsOf = (content: any): any[] => (Array.isArray(content) ? content : typeof content === 'string' ? [content] : []);
const visible = (parts: any[]) => parts.some((p) => { const t = textOf(p); return t !== null && t.trim() !== '' && t !== GEMINI_PLACEHOLDER; });
const nudgeOnly = (parts: any[]) => parts.length > 0 && parts.every((p) => NUDGES.has(textOf(p) ?? ''));
const endsInNudge = (parts: any[]) => NUDGES.has(textOf(parts.at(-1)) ?? '');

/** null when a lowered request has Hermes's recovery shape, else why not: its last turn ends in Hermes's nudge, and the turn
 *  before a nudge-only last turn replays no visible model text (a Responses body may also be Hermes's bare first retry:
 *  trailing reasoning with no assistant text). A last turn that merged earlier input with the nudge means Hermes added no
 *  assistant row for the cut answer, so nothing visible was kept. */
export function recoveryShape(body: Body): string | null {
  if (Array.isArray(body.contents)) {
    const turns: any[] = body.contents;
    const last = turns.at(-1);
    if (last?.role !== 'user' || !endsInNudge(partsOf(last.parts))) return "its last turn is not Hermes's continuation nudge";
    if (!nudgeOnly(partsOf(last.parts))) return null;
    const prev = turns.at(-2);
    return prev?.role === 'model' && visible(partsOf(prev.parts)) ? 'it replays visible model text from the cut answer' : null;
  }
  if (Array.isArray(body.input)) {
    const items: any[] = body.input;
    let i = items.length - 1;
    const nudged = i >= 0 && items[i]?.role === 'user' && nudgeOnly(partsOf(items[i].content));
    while (i >= 0 && items[i]?.role === 'user' && nudgeOnly(partsOf(items[i].content))) i--;
    let reasoning = false;
    for (; i >= 0 && (items[i]?.type === 'reasoning' || items[i]?.role === 'assistant'); i--) {
      if (items[i].type === 'reasoning') reasoning = true;
      else if (visible(partsOf(items[i].content))) return 'it replays visible model text from the cut answer';
    }
    return nudged || reasoning ? null : "its last turn is neither Hermes's nudge nor a reasoning-only retry";
  }
  const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
  let i = messages.length - 1;
  if (messages[i]?.role !== 'user' || !endsInNudge(partsOf(messages[i].content))) return "its last turn is not Hermes's continuation nudge";
  if (!nudgeOnly(partsOf(messages[i].content))) return null;
  while (i >= 0 && messages[i]?.role === 'user' && nudgeOnly(partsOf(messages[i].content))) i--;
  return messages[i]?.role === 'assistant' && visible(partsOf(messages[i].content)) ? 'it replays visible model text from the cut answer' : null;
}

const EFFORT_KEYS = ['reasoning_effort', 'output_config_effort', 'thinking_type', 'thinking_budget_tokens', 'thinking_level'] as const;
const sentLabel = (fields: Record<string, unknown>) => EFFORT_KEYS.filter((k) => fields[k] !== undefined && fields[k] !== null).map((k) => k + '=' + fields[k]).join(',') || 'none';
const byAt = (a: UsageLine, b: UsageLine) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
const finish = (l: UsageLine | undefined) => (typeof l?.finish_reason === 'string' ? l.finish_reason : '');
const after = (l: UsageLine | undefined) => ({ after_finish: finish(l) || null, after_output_tokens: l?.output_tokens ?? null, after_reasoning_tokens: typeof l?.reasoning_tokens === 'number' ? l.reasoning_tokens : null });

/** Amendment 6 for one record. lines are the trial's usage lines (its meter key), captureFile its kept request capture or
 *  null, unsentDefault the effort.unsent_default of its harness_settings.json. */
export function checkRecovery(r: FrontierTrialRecord, lines: UsageLine[], captureFile: string | null, unsentDefault: string | null = null): RecoveryCheck {
  const out = (matched: boolean, reason: string, evidence: RecoveryCheck['evidence'] = null, lowered: RecoveryCheck['lowered'] = []): RecoveryCheck => ({ trial_id: r.trial_id, cell: r.cell, matched, reason, evidence, lowered });
  if (r.frontier?.infra_class !== 'effort_mismatch') return out(false, 'not an effort_mismatch');
  if (r.harness !== 'hermes') return out(false, 'not a Hermes cell');
  const level = r.frontier.efforts_requested?.[r.model];
  if (!level) return out(false, 'no requested effort on the record');
  const provider = r.model.split(':')[0]!;
  const sent = lines.filter(reachedProvider).sort(byAt);
  const capture = captureFile ? readCapture(captureFile) : null;
  const lowered: RecoveryCheck['lowered'] = [];
  if (capture) {
    const ev = 'usage+capture' as const;
    if (capture.truncated) return out(false, 'the request capture hit its size cap, so not every lowered request can be read', ev);
    if (sent.length < capture.requests.length) return out(false, 'the usage log has ' + sent.length + ' line(s) for ' + capture.requests.length + ' captured request(s), so they cannot be paired', ev);
    if (capture.requests.some((q, i) => q.route !== sent[i]!.route)) return out(false, 'the captured requests and the usage lines disagree on routes in order, so they cannot be paired', ev);
    const loop = new Set(agentLoopRequests(capture.requests, r.model).map((q) => q.body));
    const seq = capture.requests.flatMap((q, i) => (q.body && loop.has(q.body) ? [{ body: q.body as Body, line: sent[i]! }] : []));
    for (const [i, q] of seq.entries()) {
      const fields = effortFields(q.body);
      if (sentPreregistered(provider, fields, level, unsentDefault)) continue;
      const prev = seq[i - 1]?.line;
      lowered.push({ at: q.line.at, sent: sentLabel(fields as Record<string, unknown>), ...after(prev) });
      if (!TRUNCATED.test(finish(prev))) return out(false, 'a lowered agent-loop request (' + lowered.at(-1)!.sent + ' at ' + q.line.at + ') does not follow an answer cut at the output cap', ev, lowered);
      const shape = recoveryShape(q.body);
      if (shape) return out(false, 'the lowered agent-loop request at ' + q.line.at + " is not Hermes's truncation recovery: " + shape, ev, lowered);
    }
    if (!lowered.length) return out(false, 'the capture shows no lowered agent-loop request', ev);
    return out(true, lowered.length + " lowered agent-loop request(s), each right after an answer cut at the output cap and each in Hermes's recovery shape", ev, lowered);
  }
  const seq = sent.filter((l) => l.model !== null && l.provider + ':' + l.model === r.model);
  for (const [i, l] of seq.entries()) {
    const fields = Object.fromEntries(EFFORT_KEYS.filter((k) => l[k] !== undefined && l[k] !== null).map((k) => [k, l[k]]));
    if (sentPreregistered(provider, fields as ReturnType<typeof effortFields>, level, unsentDefault)) continue;
    lowered.push({ at: l.at, sent: sentLabel(fields), ...after(seq[i - 1]) });
    if (!TRUNCATED.test(finish(seq[i - 1]))) return out(false, 'a lowered request (' + lowered.at(-1)!.sent + ' at ' + l.at + ') does not follow an answer cut at the output cap', 'usage', lowered);
  }
  if (!lowered.length) return out(false, 'the usage log shows no lowered request on the cell model', 'usage');
  const loop = r.frontier.efforts_agent_loop;
  if (loop && lowered.length !== loop.requests - loop.matching) return out(false, 'the usage log shows ' + lowered.length + ' lowered request(s) on the cell model; the record counts ' + (loop.requests - loop.matching) + ' agent-loop mismatch(es)', 'usage', lowered);
  return out(true, lowered.length + ' lowered request(s), each right after an answer cut at the output cap (usage log only; no request capture kept)', 'usage', lowered);
}

/** The record as amendment 6 scores it: to-trials.ts infraClass with the effort check left out, then to-trials.ts recordOf's
 *  termination and grade rules for the classes that come after effort_mismatch. */
export function rescore(r: FrontierTrialRecord, lines: UsageLine[], verifierStdout: string | null, check: RecoveryCheck): FrontierTrialRecord {
  const f = r.frontier;
  const h: HarborTrial = { name: f.harbor_trial, dir: '', task: r.task, cell: r.cell, attempt: f.attempt, model: r.model, started_at: r.started_at, finished_at: r.ended_at, finished: true, reward: f.reward, exception: f.exception, verifier_unavailable: verifierUnavailable(verifierStdout ?? '') };
  const infra: InfraClass | null = infraClass(h, r.usage !== null, lines, null, (r as { gstack?: Parameters<typeof infraClass>[4] }).gstack ?? null, false, false, { containerOom: r.infra?.oom_killed === true, cellModel: r.model });
  const graded = h.reward !== null && infra !== 'verifier_unavailable' && infra !== 'container_oom';
  let termination: Termination;
  if (infra === 'container_oom') termination = 'infra_error';
  else if (infra === 'agent_timeout') termination = 'timeout';
  else if (infra === 'gstack_exposure_mismatch' || infra === 'verifier_unavailable' || infra === 'setup_failed' || infra === 'no_model_response') termination = 'infra_error';
  else if (h.exception && infra === 'rate_limited') termination = 'infra_error';
  else if (h.exception) termination = 'harness_error';
  else termination = graded ? 'completed' : 'infra_error';
  const grade = !graded ? 'n/a' : h.reward! >= 1 ? 'pass' : 'fail';
  const predicates: PredicateResult[] = graded ? [{ id: 'verifier_reward', kind: 'required', passed: h.reward! >= 1, evidence: 'reward=' + h.reward }] : [];
  const { error: _error, ...rest } = r;
  return {
    ...rest, termination, grade, predicates,
    ...(termination === 'infra_error' ? { error: "amendment 6: the effort was lowered by Hermes's thinking-only truncation recovery, but the trial is still infra_error (" + (infra ?? 'ungraded') + ')' } : {}),
    frontier: { ...f, infra_class: infra, amendment_6: { tag: TRUNCATION_RECOVERY_TAG, original: { termination: r.termination, grade: r.grade, infra_class: f.infra_class, error: r.error ?? null }, evidence: check.evidence, lowered: check.lowered } },
  } as FrontierTrialRecord;
}

/** Every usage line under a results directory: proxy-usage.ndjson, merge-shards.ts's <shard>.proxy-usage.ndjson and
 *  merge-stages.ts's shards/<name>/<label>/proxy-usage.ndjson. Trial directories and Harbor's run tree are skipped. */
/** Every proxy-usage ndjson file under a results directory, skipping trials/ and run/. */
export function usageFiles(results: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (depth < 4 && name !== 'trials' && name !== 'run') walk(p, depth + 1); continue; }
      if (/(^|[.])proxy-usage[.]ndjson$/.test(name)) files.push(p);
    }
  };
  walk(results, 0);
  return files;
}

const AGENT_FILE_LIMIT = 32 * 1024 * 1024;
const readRegular = (p: string): string | null => {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > AGENT_FILE_LIMIT) return null;
  return readFileSync(p, 'utf8');
};

export function readUsageLines(results: string): UsageLine[] {
  const out: UsageLine[] = [];
  for (const p of usageFiles(results)) {
    const lines = readFileSync(p, 'utf8').split('\n').filter((l) => l.trim());
    lines.forEach((l, i) => {
      try { out.push(JSON.parse(l) as UsageLine); }
      catch (e) { if (i < lines.length - 1) throw e; }
    });
  }
  return out;
}

export interface TruncationRecovery { records: TrialRecord[]; checks: RecoveryCheck[] }

/** Amendment 6 over a results directory's records: every record, rescored where the rule matches (any other record is the
 *  same object), and one check per effort_mismatch record of a Hermes cell. Each record's files come from trial-dir.ts: its
 *  trials/ copy, else Harbor's run/jobs/ directory under results or captureRoots (a shard whose records to-trials.ts recover
 *  rebuilt with paths {}); with no capture found, the usage log alone decides, and the check says which evidence it used. */
export function applyTruncationRecovery(records: TrialRecord[], results: string, usage: UsageLine[] = readUsageLines(results), captureRoots: string[] = []): TruncationRecovery {
  const byKey = new Map<string, UsageLine[]>();
  for (const l of usage) byKey.set(l.key, [...(byKey.get(l.key) ?? []), l]);
  const checks: RecoveryCheck[] = [];
  const out = records.map((t) => {
    const r = t as FrontierTrialRecord;
    if (r.harness !== 'hermes' || r.frontier?.infra_class !== 'effort_mismatch') return t;
    const name = r.frontier.harbor_trial;
    const lines = [...(byKey.get(name) ?? []), ...(byKey.get('slot:' + name) ?? [])];
    const { dir, from, reason } = trialDir(r, results, captureRoots);
    const read = (p: string) => (dir ? readRegular(join(dir, p)) : null);
    const capture = dir && existsSync(join(dir, 'proxy-capture', CAPTURE_FILE)) ? join(dir, 'proxy-capture', CAPTURE_FILE) : null;
    const note = capture ? undefined : reason ?? 'no proxy-capture/' + CAPTURE_FILE + ' in its ' + from + ' copy';
    const settingsRaw = read(join('agent', 'harness_settings.json'));
    const unsentDefault = (() => { if (!settingsRaw) return null; try { return (JSON.parse(settingsRaw) as { effort?: { unsent_default?: string } }).effort?.unsent_default ?? null; } catch { return null; } })();
    const check = { ...checkRecovery(r, lines, capture, unsentDefault), capture_from: capture ? from : null, ...(note ? { capture_note: note } : {}) };
    checks.push(check);
    return check.matched ? rescore(r, lines, read(join('verifier', 'test-stdout.txt')), check) : t;
  });
  return { records: out, checks };
}

const round = (x: number | null | undefined, d = 6) => (x === null || x === undefined ? null : Number(x.toFixed(d)));
const pct = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${(100 * x).toFixed(1)}%`);
const pts = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}`);
const ciPct = (c: [number, number] | null | undefined) => (c ? `[${pct(c[0])}, ${pct(c[1])}]` : '[no interval]');
const ciPts = (c: [number, number] | null | undefined) => (c ? `[${pts(c[0])}, ${pts(c[1])}]` : '[no interval]');
const pv = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : x.toFixed(4));

/** Amendment 6: the analysis with Hermes's thinking-only truncation recovery scored (recovery.records), and the analysis
 *  under the original rule (input.records as written), with a truncation_recovery block comparing the Hermes cells both ways. */
export function analyzeWithTruncationRecovery(input: FrontierInput, spec: FrontierSpec, recovery: TruncationRecovery) {
  const original = analyzeFrontier(input, spec);
  const amended = analyzeFrontier({ ...input, records: recovery.records }, spec);
  const hermes = spec.cells.filter((c) => c.harness === 'hermes').map((c) => c.id);
  const pairView = (p: FrontierAnalysis['pairs'][number]) => ({ tasks_paired: p.tasks_paired, delta: p.delta, ci95: p.ci95, holm_p: p.holm_p, holm_p_noninferiority: p.holm_p_noninferiority });
  const cells = hermes.map((id) => {
    const checks = recovery.checks.filter((k) => k.cell === id);
    const tagged = checks.filter((k) => k.matched).length;
    const recorded = input.records.filter((t) => t.cell === id).length;
    const a = amended.cells.find((x) => x.id === id)!, o = original.cells.find((x) => x.id === id)!;
    return {
      cell: id, recorded, effort_mismatch_original_rule: checks.length, tagged, tag_rate: recorded ? round(tagged / recorded) : null, stayed_infra: checks.length - tagged,
      tagged_scored: recovery.records.filter((t) => t.cell === id && (t as { frontier?: { amendment_6?: unknown } }).frontier?.amendment_6 && !EXCLUDED.has(t.termination)).length,
      amendment_6: { scored: a.trials.scored, pass_rate: a.pass_rate, verdict: a.verdict },
      original_rule: { scored: o.trials.scored, pass_rate: o.pass_rate, verdict: o.verdict },
      pairs: amended.pairs.filter((p) => p.cell === id || p.home === id).map((p) => ({ id: p.id, amendment_6: pairView(p), original_rule: pairView(original.pairs.find((q) => q.id === p.id)!) })),
    };
  });
  const block = {
    rule: 'amendment 6 of frontier-shootout-2026-11: an effort_mismatch trial of a Hermes cell is scored as its graded outcome when every lowered agent-loop request directly follows an answer cut at the output cap, and, where the request capture is kept, each lowered request is Hermes\'s own continuation; every other effort_mismatch stays infra_error',
    tag: TRUNCATION_RECOVERY_TAG, original_rule_files: ['analysis-original-rule.json', 'analysis-original-rule.md'],
    cells, trials: recovery.checks,
  };
  return { analysis: { ...amended, truncation_recovery: block }, original };
}

export function renderTruncationRecovery(b: ReturnType<typeof analyzeWithTruncationRecovery>['analysis']['truncation_recovery']): string {
  const out = ['', '## Hermes cells under amendment 6 and under the original rule', '', 'Amendment 6 scores an effort_mismatch trial of a Hermes cell as its graded outcome, tagged "' + b.tag + '", when Hermes lowered the effort only in its own recovery from an answer cut at the output cap. Every other effort_mismatch stays excluded. The tables above use amendment 6; analysis-original-rule.md has the whole analysis under the original rule.', ''];
  out.push('| Cell | Tagged / recorded (rate) | effort_mismatch under the original rule (stayed infra) | Scored: amendment 6 / original | Pass rate [95% CI]: amendment 6 | Pass rate [95% CI]: original | Verdict: amendment 6 / original |', '|---|---|---|---|---|---|---|');
  for (const c of b.cells) out.push('| ' + c.cell + ' | ' + c.tagged + ' / ' + c.recorded + ' (' + pct(c.tag_rate) + ') | ' + c.effort_mismatch_original_rule + ' (' + c.stayed_infra + ') | ' + c.amendment_6.scored + ' / ' + c.original_rule.scored + ' | ' + (c.amendment_6.pass_rate ? pct(c.amendment_6.pass_rate.estimate) + ' ' + ciPct(c.amendment_6.pass_rate.ci95) : 'n/a') + ' | ' + (c.original_rule.pass_rate ? pct(c.original_rule.pass_rate.estimate) + ' ' + ciPct(c.original_rule.pass_rate.ci95) : 'n/a') + ' | ' + c.amendment_6.verdict + ' / ' + c.original_rule.verdict + ' |');
  const pairs = b.cells.flatMap((c) => c.pairs).filter((p, i, all) => all.findIndex((q) => q.id === p.id) === i);
  if (pairs.length) {
    out.push('', '| Pair | Difference [95% CI]: amendment 6 | Difference [95% CI]: original | Tasks paired: amendment 6 / original | Holm p: amendment 6 / original |', '|---|---|---|---|---|');
    for (const p of pairs) out.push('| ' + p.id + ' | ' + pts(p.amendment_6.delta) + ' ' + ciPts(p.amendment_6.ci95) + ' | ' + pts(p.original_rule.delta) + ' ' + ciPts(p.original_rule.ci95) + ' | ' + p.amendment_6.tasks_paired + ' / ' + p.original_rule.tasks_paired + ' | ' + pv(p.amendment_6.holm_p) + ' / ' + pv(p.original_rule.holm_p) + ' |');
  }
  const kept = b.trials.filter((t) => !t.matched);
  if (kept.length) { out.push('', 'effort_mismatch trials that stay excluded:'); for (const t of kept) out.push('- ' + t.trial_id + ': ' + t.reason + '.'); }
  return out.join('\n') + '\n';
}
