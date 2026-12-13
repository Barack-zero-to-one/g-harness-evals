#!/usr/bin/env bun
// The R78 check of the matching judge for review-proven-bugs (internal-task; plan "Judge check"): each judge is checked
// against at least MIN_OUTPUTS of its outputs, labelled blind by a model panel (Gemini 4 Neon, Gemini 4 Carbon, GPT-6.3
// Astra, Claude Opus 5.5, less the judge's own family, plus a 4th independent provider family — xai:grok-4.7 — whenever
// excluding the judge's family leaves fewer than 3 provider families, per org rules R131 & R138 amended 2026-12-01,
// HA217 B1), with a row per arm and both raw stratified kappa and IPW population kappa at least KAPPA_BAR, read per arm.
// Checked by a model panel, not people. The panel's label is family-weighted (org rule R138): one vote per provider
// family, Neon and Carbon 0.5 each, Grok 1.0, Opus/Astra 1.0, a strict majority of the weight cast or cant-tell
// (family-majority.ts). Calibration fails if the fraction of labels dropped as cant-tell exceeds MAX_CANT_TELL_DROP (15%).
//
// - plan: which judge scores which arm (llm.ts judgeFor, refused when a judge shares its family with a model under
//   test), its panel (>=3 provider families, seating xai:grok-4.7 when needed) and the per-arm target. Keyless.
// - sample: each planned arm's located findings the judge ruled on, split into a match stratum and a no-match stratum
//   (cant-tell is no match), PER_ARM_MIN per arm at least (more when the judge covers few arms, so the total reaches
//   MIN_OUTPUTS) plus SPARE, half from each stratum where it can, sampled uniformly without replacement within each
//   stratum (seeded shuffle) so every item in a stratum shares the exact inclusion probability n / N used for IPW kappa;
//   then topped up uniformly across arms to MIN_OUTPUTS. A planned arm
//   short of its target, or with no located findings at all, gets a note. This is the counted run's check (--scope
//   located, the default), read before any verdict: analyze.ts gives no verdict while an arm's check is unread and
//   FIX-METHOD when it failed.
// - sample --scope all: the pilot's check (R111), before freeze, when located findings alone are too few. The pool is
//   every finding in ok sessions on the suite's units, located or not, from several sources (loadSources): the pilot
//   sessions and earlier uncounted sessions on the same units. Each planned arm takes every located finding first
//   (within SLACK of a bug's location, or of a clean PR's break zone), then a seeded draw of its other findings up to
//   the per-arm target. Findings from arms outside the plan (cells.json) are skipped and counted. The judge rules on the sample in packets of its own (judge-packets.jsonl), with the same brief
//   and material as the panel; a clean PR's material is its reproduced break, or a statement that none reproduced.
// - label: the panel reads the sampled findings in judge.ts's packets, the same brief and material, with no arm, no
//   cell and no judge ruling, through the metering proxy (judge.ts runPackets). The panel's Gemini requests use
//   scripts/review-bugs/third-model-label.ts's body and parser.
// - score: raw stratified Cohen's kappa (scripts/review-bugs/rejudge.ts kappa) and inverse-probability-weighted (IPW)
//   population kappa (each item weighted by 1 / sample_prob of its stratum within its arm), with every cant-tell, the
//   judge's or the panel's, a disagreement; raw agreement, prevalence, 95% bootstrap ranges, dropped cant-tell fraction
//   (per arm and per judge, failing over MAX_CANT_TELL_DROP = 15%), and false-positive/false-negative parity per arm.
//   An output counts as labelled when panel labels from at least two families came back. An arm passes with at least
//   PER_ARM_MIN labelled outputs (short arms are reported as short), cant-tell drop <= 15%, raw kappa >= KAPPA_BAR and
//   IPW kappa >= KAPPA_BAR (both numbers are reported if only one passes); a judge needs MIN_OUTPUTS labelled outputs
//   in all and pooled cant-tell drop <= 15%. Beside each arm's kappa, a sensitivity line gives kappa on its located
//   findings alone, with its n; under KAPPA_BAR with LOCATED_FLAG_N or more, the arm is flagged.
//
//   bun scripts/review-proven-bugs/score/judge-check.ts plan --cells <cells.json>
//   bun scripts/review-proven-bugs/score/judge-check.ts sample --suite <suite.json> --sessions <f> [--sessions ...]
//     --judge <verdicts.jsonl> --cells <cells.json> --seed <n> --out <dir>
//   bun scripts/review-proven-bugs/score/judge-check.ts sample --scope all --suite <suite.json> --sessions <label>=<path>
//     [--sessions ...] [--breaks <breaks.checked.jsonl>] --cells <cells.json> --seed <n> --out <dir>
//   bun scripts/review-proven-bugs/score/judge-check.ts label --packets <dir>/packets.jsonl --out <dir> --run-id <id>
//     --lease-usd <n> --ledger <file> [--concurrency 4] [--skip-done <earlier label dir> ...]
//       --skip-done re-reads only the packets an earlier run left without labels; pass every earlier run's verdicts.jsonl
//       to score. Re-read before scoring: one missing Opus or Astra read leaves an output with one family, unlabelled.
//   bun scripts/review-proven-bugs/score/judge-check.ts score --sample <dir>/sample.json --judge <verdicts.jsonl>
//     --labels <verdicts.jsonl> [--labels ...] [--cells <cells.json> --write-cells <file>]
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { seededRandom } from '../../../runner/stats/paired.ts';
import { kappa } from '../../review-bugs/rejudge.ts';
import { bootKappa } from '../../review-bugs/third-model-score.ts';
import type { BreakRow } from './decoy-break.ts';
import { bugMaterial, buildPackets, cellModels, OUTPUT_CHARS, runPackets, TEST_CHARS, worstFirstTurn, type Packet, type ReadRow } from './judge.ts';
import { familyWeightedMajority } from './family-majority.ts';
import { ASTRA, CARBON, family, GROK, judgeForCells, NEON, OPUS, sha256 } from './llm.ts';
import { allItems, fail, isExcludedStatus, judgeIndex, judgeItems, loadSuite, readJsonl, ScoreError, type Item, type Located } from './score.ts';
import { findingKey, SESSION_STATUSES, type CellConfig, type CleanUnit, type JudgeRow, type MatchVerdict, type SessionRecord, type Suite, type Unit } from './types.ts';

export const MIN_OUTPUTS = 100;
export const PER_ARM_MIN = 30;
export const KAPPA_BAR = 0.6;
/** Maximum share of panel labels dropped as cant-tell before calibration fails (R131/R138 amended 2026-12-01, HA217 B1). */
export const MAX_CANT_TELL_DROP = 0.15;
/** Minimum distinct provider families seated on a calibration panel (R131/R138 amended 2026-12-01, HA217 B1). */
export const MIN_PANEL_FAMILIES = 3;
/** Independent 4th-family backups seated at weight 1.0 when excluding the judge leaves fewer than MIN_PANEL_FAMILIES. */
export const FOURTH_FAMILY_BACKUPS: readonly string[] = [GROK];
/** Extra share sampled per arm above its minimum, so a refused or unanswered read does not leave the arm short. */
export const SPARE = 0.1;
/** The located-only kappa flags an arm under KAPPA_BAR once it rests on this many located outputs. */
export const LOCATED_FLAG_N = 15;

/**
 * The blind panel for a judge (R131/R138 amended 2026-12-01, HA217 B1): Neon, Carbon, Astra and Opus, less every model
 * of the judge's own family (and any extra excluded families), seating a 4th independent provider family (xai:grok-4.7)
 * at weight 1.0 whenever exclusions leave fewer than 3 distinct provider families.
 */
export function panelFor(judge: string, excludeFamilies: readonly string[] = []): string[] {
  const excluded = new Set([family(judge), ...excludeFamilies]);
  const panel = [NEON, CARBON, ASTRA, OPUS].filter((m) => !excluded.has(family(m)));
  const seated = new Set(panel.map(family));
  for (const backup of FOURTH_FAMILY_BACKUPS) {
    if (seated.size >= MIN_PANEL_FAMILIES) break;
    const fam = family(backup);
    if (excluded.has(fam) || seated.has(fam)) continue;
    panel.push(backup);
    seated.add(fam);
  }
  if (seated.size < MIN_PANEL_FAMILIES) fail('panel for ' + judge + ' spans only ' + seated.size + ' provider families, fewer than ' + MIN_PANEL_FAMILIES);
  return panel;
}

/** A sampled output. located is false only in the pilot's scope, where verdict is absent until the judge reads it. */
export interface Sampled {
  key: string;
  cell: string;
  arm: string;
  verdict?: MatchVerdict;
  stratum: 'match' | 'no-match' | 'located' | 'other';
  gap: number | null;
  located?: boolean;
  /** Sampling probability of this item's stratum within its arm, in (0, 1]; IPW weight is 1 / sample_prob. */
  sample_prob?: number;
  stratum_pool?: number;
  stratum_sampled?: number;
}
export interface Source { label: string; path: string; pass_offset: number; sessions: number; findings: number; skipped: Record<string, number>; unanchored: number }
export interface Sample { judge: string; panel: string[]; per_arm_target: number; arms?: string[]; scope?: 'located' | 'all'; items: Sampled[]; notes: string[] }
export interface JudgePlan { judge: string; panel: string[]; arms: string[]; per_arm_min: number; per_arm_target: number; min_outputs: number }

const armOf = (l: { cell: string; arm: string }) => l.cell + '/' + l.arm;
const perArmMin = (arms: number, o: { min: number; perArm: number }) => Math.max(o.perArm, Math.ceil(o.min / Math.max(arms, 1)));
const perArmTarget = (arms: number, o: { min: number; perArm: number }) => Math.ceil(perArmMin(arms, o) * (1 + SPARE) - 1e-9);

/** Which judge scores which arm, with its panel and targets; refuses a judge from the family of a model it scores. */
export function judgePlan(cells: CellConfig[], judgeOf: (model: string) => string = judgeForCells(cells), o = { min: MIN_OUTPUTS, perArm: PER_ARM_MIN }): JudgePlan[] {
  const arms = new Map<string, string[]>();
  for (const c of cells) {
    const judge = judgeOf(c.model);
    if (family(judge) === family(c.model)) fail(c.id + ' (' + c.model + ') would be judged by ' + judge + ', a model of its own family');
    arms.set(judge, [...(arms.get(judge) ?? []), ...c.arms.map((a) => c.id + '/' + a)]);
  }
  return [...arms].sort(([a], [b]) => (a < b ? -1 : 1)).map(([judge, as]) => {
    const min = perArmMin(as.length, o);
    return { judge, panel: panelFor(judge), arms: as.sort(), per_arm_min: min, per_arm_target: perArmTarget(as.length, o), min_outputs: Math.max(o.min, o.perArm * as.length) };
  });
}

/** The stratified sample per judge from its located findings and its rulings on them, sampled uniformly within each weighted stratum so IPW weights are unbiased. */
export function drawSample(located: Located[], rows: JudgeRow[], judgeOfCell: (cell: string) => string, seed: number, o: { min: number; perArm: number; plan?: JudgePlan[] } = { min: MIN_OUTPUTS, perArm: PER_ARM_MIN }): Sample[] {
  const verdicts = judgeIndex(rows);
  const judges = [...new Set([...located.map((l) => judgeOfCell(l.cell)), ...(o.plan ?? []).map((p) => p.judge)])].sort();
  return judges.map((judge) => {
    const rng = seededRandom(seed);
    const mine = located.filter((l) => judgeOfCell(l.cell) === judge).map((l): Sampled & { r: number; r2: number } => {
      const v = verdicts.get(l.key) ?? fail(l.key + ' has no judge row; judge every located finding before sampling');
      if (v.judge !== judge) fail(l.key + ' was ruled by ' + v.judge + ', not its cross-family judge ' + judge);
      return { key: l.key, cell: l.cell, arm: l.arm, verdict: v.verdict, stratum: v.verdict === 'match' ? 'match' : 'no-match', gap: l.gap, r: 0, r2: 0 };
    }).sort((a, b) => (a.key < b.key ? -1 : 1));
    for (const m of mine) { m.r = rng(); m.r2 = rng(); }
    const planned = o.plan?.find((p) => p.judge === judge)?.arms;
    for (const x of mine) if (planned && !planned.includes(armOf(x))) fail(x.key + ' is in ' + armOf(x) + ', which the plan does not give to ' + judge);
    const arms = planned ?? [...new Set(mine.map(armOf))].sort();
    const target = perArmTarget(arms.length, o);
    const notes: string[] = [];
    const taken = new Set<string>();
    const ordered = (xs: typeof mine, s: 'match' | 'no-match') => xs.filter((x) => x.stratum === s).sort((a, b) => a.r - b.r);
    for (const arm of arms) {
      const pool = mine.filter((x) => armOf(x) === arm);
      const m = ordered(pool, 'match'), n = ordered(pool, 'no-match');
      const half = Math.ceil(target / 2);
      const pick = [...m.slice(0, half), ...n.slice(0, half)];
      const rest = [...m.slice(half), ...n.slice(half)].sort((a, b) => a.r - b.r);
      while (pick.length < target && rest.length) pick.push(rest.shift()!);
      for (const x of pick.slice(0, target)) taken.add(x.key);
      const got = Math.min(pick.length, target);
      if (got < target) notes.push(arm + ': ' + got + ' located findings, fewer than the ' + target + ' per-arm target');
      if (!pool.length) notes.push(arm + ': no located findings to sample');
      else if (!m.length || !n.length) notes.push(arm + ': no ' + (m.length ? 'no-match' : 'match') + ' rulings to sample');
    }
    const left = mine.filter((x) => !taken.has(x.key)).sort((a, b) => a.r2 - b.r2);
    while (taken.size < o.min && left.length) taken.add(left.shift()!.key);
    if (taken.size < o.min) notes.push('only ' + taken.size + ' located findings in all, fewer than the ' + o.min + ' outputs R78 needs');
    return { judge, panel: panelFor(judge), per_arm_target: target, arms, items: withStratumProbs(mine, taken), notes };
  });
}

/** Stamps each sampled item with its within-arm stratum sampling probability n / N (so IPW weight is N / n). */
function withStratumProbs(mine: ReadonlyArray<Sampled & { r: number; r2?: number }>, taken: ReadonlySet<string>): Sampled[] {
  const poolCounts = new Map<string, number>();
  const sampleCounts = new Map<string, number>();
  for (const x of mine) {
    const k = armOf(x) + '\u0000' + x.stratum;
    poolCounts.set(k, (poolCounts.get(k) ?? 0) + 1);
    if (taken.has(x.key)) sampleCounts.set(k, (sampleCounts.get(k) ?? 0) + 1);
  }
  return mine.filter((x) => taken.has(x.key)).map(({ r: _r, r2: _r2, ...x }) => {
    const k = armOf(x) + '\u0000' + x.stratum;
    const pool = poolCounts.get(k)!, sampled = sampleCounts.get(k)!;
    return { ...x, sample_prob: sampled / pool, stratum_pool: pool, stratum_sampled: sampled };
  });
}

/**
 * The pilot's sample per judge (--scope all): each planned arm takes every located finding, then a seeded draw of its
 * other findings up to the per-arm target; then other findings across arms top the judge up to MIN_OUTPUTS.
 */
export function drawPilotSample(items: Item[], judgeOfCell: (cell: string) => string, seed: number, o: { min: number; plan: JudgePlan[] }): Sample[] {
  for (const x of items) if (!o.plan.some((p) => p.judge === judgeOfCell(x.cell) && p.arms.includes(armOf(x)))) fail(x.key + ' is in ' + armOf(x) + ', which the plan gives to no judge');
  return o.plan.map((p) => {
    const rng = seededRandom(seed);
    const mine = items.filter((x) => judgeOfCell(x.cell) === p.judge).sort((a, b) => (a.key < b.key ? -1 : 1))
      .map((x): Sampled & { r: number } => ({ key: x.key, cell: x.cell, arm: x.arm, stratum: x.located ? 'located' : 'other', gap: x.gap, located: x.located, r: rng() }));
    const notes: string[] = [];
    const taken = new Set<string>();
    for (const arm of p.arms) {
      const pool = mine.filter((x) => armOf(x) === arm);
      const located = pool.filter((x) => x.located);
      const other = pool.filter((x) => !x.located).sort((a, b) => a.r - b.r);
      const pick = [...located, ...other.slice(0, Math.max(0, p.per_arm_target - located.length))];
      for (const x of pick) taken.add(x.key);
      if (!pool.length) notes.push(arm + ': no findings to sample');
      else if (pick.length < p.per_arm_target) notes.push(arm + ': ' + pick.length + ' findings (' + located.length + ' located), fewer than the ' + p.per_arm_target + ' per-arm target');
    }
    const left = mine.filter((x) => !taken.has(x.key)).sort((a, b) => a.r - b.r);
    while (taken.size < o.min && left.length) taken.add(left.shift()!.key);
    if (taken.size < o.min) notes.push('only ' + taken.size + ' findings in all, fewer than the ' + o.min + ' outputs R78 needs');
    return { judge: p.judge, panel: p.panel, per_arm_target: p.per_arm_target, arms: p.arms, scope: 'all' as const, items: withStratumProbs(mine, taken), notes };
  });
}

const PASS_OFFSET = 1000;
const SESSION_FILE = 'session.json';

/** A rig session.json (the rig's record.ts) as a SessionRecord; findings without a file and line range are dropped. */
export function fromRig(s: any): { session: SessionRecord; unanchored: number } {
  const ok = s?.terminal?.state === 'ok';
  const all = ok ? (s.findings ?? []) as any[] : [];
  const findings = all.flatMap((f) => {
    const file = typeof f?.path === 'string' && f.path ? f.path : typeof f?.file === 'string' && f.file ? f.file : null;
    const lines = Array.isArray(f?.head_lines) ? f.head_lines : f?.head_lines === undefined && Array.isArray(f?.lines) ? f.lines : null;
    return file && lines ? [{ id: String(f.id), file, lines: lines as [number, number], blocking: Boolean(f.blocking), claim: String(f.claim ?? '') }] : [];
  });
  const opened = typeof s?.exposure?.skill_opened === 'boolean' ? { skill_opened: s.exposure.skill_opened } : {};
  return { session: { cell: s.cell, arm: s.arm, pass: s.pass, unit: String(s.unit).replace('@', ':'), status: s?.terminal?.state, findings, usd: typeof s?.cost?.usd === 'number' && Number.isFinite(s.cost.usd) && s.cost.usd >= 0 ? s.cost.usd : null, wall_seconds: Math.round(Number(s.wall_ms ?? 0) / 1000), ...opened }, unanchored: all.length - findings.length };
}

const rigFiles = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).filter((p) => basename(p).endsWith(SESSION_FILE)).sort().map((p) => join(dir, p));

/**
 * Sessions for the pilot's judge check from several sources, each label=path: a jsonl of SessionRecord rows, a rig
 * session.json, or a directory searched for rig files named session.json or ending in it (H1-told.session.json). A source's passes are offset by PASS_OFFSET times
 * its position, so the same cell, arm and unit from two sources keep apart. Sessions on units outside the suite are
 * skipped and counted per unit.
 */
export function loadSources(specs: string[], suite: Suite): { sessions: SessionRecord[]; sources: Source[] } {
  const units = new Set(suite.units.map((u) => u.id));
  const sessions: SessionRecord[] = [];
  const sources = specs.map((spec, i): Source => {
    const eq = spec.indexOf('=');
    const [label, path] = eq > 0 ? [spec.slice(0, eq), spec.slice(eq + 1)] : [basename(spec), spec];
    let rows: SessionRecord[], unanchored = 0;
    if (path.endsWith('.jsonl')) rows = readJsonl<SessionRecord>(path);
    else {
      const files = statSync(path).isDirectory() ? rigFiles(path) : [path];
      if (!files.length) fail(label + ': no ' + SESSION_FILE + ' under ' + path);
      rows = files.map((f) => { const r = fromRig(JSON.parse(readFileSync(f, 'utf8'))); unanchored += r.unanchored; return r.session; });
    }
    const src: Source = { label, path, pass_offset: i * PASS_OFFSET, sessions: 0, findings: 0, skipped: {}, unanchored };
    for (const r of rows) {
      if (!isExcludedStatus(r.status) && !(SESSION_STATUSES as readonly string[]).includes(r.status)) fail(label + ': status ' + JSON.stringify(r.status) + ' for ' + r.unit);
      if (isExcludedStatus(r.status)) continue;
      if (!units.has(r.unit)) { src.skipped[r.unit] = (src.skipped[r.unit] ?? 0) + 1; continue; }
      if (r.pass >= PASS_OFFSET) fail(label + ': pass ' + r.pass + ' is not below ' + PASS_OFFSET);
      sessions.push({ ...r, pass: r.pass + src.pass_offset });
      src.sessions++;
      src.findings += r.findings.length;
    }
    return src;
  });
  return { sessions, sources };
}

/** The packets earlier label runs did not finish (no read row with outcome done), for a re-read. */
export const pendingPackets = (packets: Packet[], reads: Pick<ReadRow, 'packet' | 'outcome'>[]) => {
  const done = new Set(reads.filter((r) => r.outcome === 'done').map((r) => r.packet));
  return packets.filter((p) => !done.has(p.id));
};

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '\n[cut at ' + n + ' characters]' : s);

/** A clean PR's material for the pilot's check: the break one outside model reproduced on it, or that none did. */
export function cleanMaterial(u: CleanUnit, breaks: readonly BreakRow[]): string {
  const head = '=== The clean pull request ' + u.repo + ' #' + u.pr + ' (head ' + u.head.slice(0, 12) + ')\n\nNo later commit fixes a bug in this pull request. ';
  const found = breaks.filter((b) => b.unit === u.id && b.outcome === 'reproduced' && b.claim);
  if (!found.length) return head + 'Two outside models tried to break it and no break reproduced, so no defect in it is known.\n';
  return head + 'An outside model reproduced the break below at the head; the other did not, so the pull request stayed in the suite.\n\n'
    + found.map((b) => '--- The break, at ' + b.claim!.changed_file + ' line ' + b.claim!.changed_line + '\n' + 'What the repository documents: ' + (b.claim!.documented ?? '') + '\n\n'
      + '--- The test or command that shows it\n' + clip(b.claim!.test_content ? (b.claim!.test_path ?? '') + '\n' + b.claim!.test_content : b.claim!.command ?? '', TEST_CHARS) + '\n\n'
      + '--- Its output at the pull request head\n' + clip(b.rerun?.out ?? '', OUTPUT_CHARS) + '\n\n--- The explanation given\n' + b.claim!.explanation + '\n').join('\n');
}

/**
 * The panel's label under R138: familyWeightedMajority over the labels cast, one vote per provider family (Neon and
 * Carbon 0.5 each), so a verdict needs a strict majority of the family weight. A tie is cant-tell. A missing label is no
 * vote, and labels from fewer than two families are cant-tell, so one model never labels an item alone.
 */
export function majority(votes: Array<{ model: string; verdict: MatchVerdict | null | undefined }>): MatchVerdict {
  const cast = votes.flatMap((v) => (v.verdict ? [{ modelId: v.model, label: v.verdict }] : []));
  if (new Set(cast.map((v) => family(v.modelId))).size < 2) return 'cant-tell';
  const r = familyWeightedMajority(cast, family);
  return r.tie ? 'cant-tell' : (r.winner as MatchVerdict);
}

export interface Agreement {
  n: number;
  raw_agreement: number | null;
  kappa: number | null;
  kappa95: [number, number] | null;
  prevalence: { judge_match: number | null; panel_match: number | null };
  cant_tell: { judge: number; panel: number };
}

export interface CantTellDrop {
  dropped: number;
  total: number;
  rate: number | null;
  max_rate: number;
  pass: boolean;
}

export interface WeightedAgreement {
  n: number;
  weight_sum: number;
  raw_agreement: number | null;
  kappa: number | null;
  kappa95: [number, number] | null;
  prevalence: { judge_match: number | null; panel_match: number | null };
}

export interface ErrorRates {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  fpr: number | null;
  fnr: number | null;
  ipw_fpr: number | null;
  ipw_fnr: number | null;
}

export interface ParityDelta {
  ref: string;
  fpr_delta: number | null;
  fnr_delta: number | null;
  ipw_fpr_delta: number | null;
  ipw_fnr_delta: number | null;
}

export interface ArmParity {
  vs_plain: ParityDelta | null;
  vs_pooled: Omit<ParityDelta, 'ref'>;
}

export interface JudgeParity {
  max_fpr_gap: number | null;
  max_fnr_gap: number | null;
  max_ipw_fpr_gap: number | null;
  max_ipw_fnr_gap: number | null;
}

const r4 = (x: number | null) => (x === null ? null : Math.round(x * 10000) / 10000);
const encodePair = (judge: readonly MatchVerdict[], panel: readonly MatchVerdict[]) => ({
  j: judge.map((x) => (x === 'cant-tell' ? 'cant-tell#judge' : x)),
  p: panel.map((x) => (x === 'cant-tell' ? 'cant-tell#panel' : x)),
});

/** Fraction of panel labels dropped as cant-tell; fails calibration above maxRate (15% under R131/R138 HA217 B1). */
export function cantTellDrop(panel: readonly MatchVerdict[], maxRate = MAX_CANT_TELL_DROP): CantTellDrop {
  const total = panel.length;
  const dropped = panel.filter((x) => x === 'cant-tell').length;
  return { dropped, total, rate: total ? r4(dropped / total) : null, max_rate: maxRate, pass: total > 0 && dropped / total <= maxRate + 1e-12 };
}

/** Inverse-probability-weighted Cohen's kappa over positive item weights w_i = 1 / sample_prob_i. */
export function weightedKappa(a: readonly string[], b: readonly string[], weights: readonly number[]): number | null {
  if (a.length !== b.length || a.length !== weights.length) fail('weightedKappa: arrays must have equal length');
  const n = a.length;
  if (!n) return null;
  let W = 0, agree = 0;
  const ma = new Map<string, number>(), mb = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const w = weights[i]!;
    if (!(w > 0) || !Number.isFinite(w)) fail('weightedKappa: weight must be positive and finite, not ' + w);
    W += w;
    if (a[i] === b[i]) agree += w;
    ma.set(a[i]!, (ma.get(a[i]!) ?? 0) + w);
    mb.set(b[i]!, (mb.get(b[i]!) ?? 0) + w);
  }
  const po = agree / W;
  let pe = 0;
  for (const c of new Set([...ma.keys(), ...mb.keys()])) pe += ((ma.get(c) ?? 0) / W) * ((mb.get(c) ?? 0) / W);
  return 1 - pe <= 1e-15 ? null : (po - pe) / (1 - pe);
}

/** 95% bootstrap interval for IPW kappa by resampling weighted item tuples with replacement. */
export function bootWeightedKappa(a: readonly string[], b: readonly string[], weights: readonly number[], draws = 2000, seed = 20261125): [number, number] | null {
  if (a.length < 2) return null;
  const rng = seededRandom(seed);
  const ks: number[] = [];
  for (let d = 0; d < draws; d++) {
    const ja: string[] = [], pb: string[] = [], ws: number[] = [];
    for (let i = 0; i < a.length; i++) {
      const idx = Math.floor(rng() * a.length);
      ja.push(a[idx]!); pb.push(b[idx]!); ws.push(weights[idx]!);
    }
    const k = weightedKappa(ja, pb, ws);
    if (k !== null) ks.push(k);
  }
  ks.sort((x, y) => x - y);
  return ks.length ? [r4(ks[Math.floor(0.025 * ks.length)]!)!, r4(ks[Math.min(ks.length - 1, Math.floor(0.975 * ks.length))]!)!] : null;
}

/** Agreement with cant-tell as a disagreement: each side's cant-tell is its own category, so it never agrees. */
export function agreement(judge: MatchVerdict[], panel: MatchVerdict[]): Agreement {
  const { j, p } = encodePair(judge, panel);
  const n = j.length;
  const share = (xs: MatchVerdict[]) => (n ? r4(xs.filter((x) => x === 'match').length / n) : null);
  return { n, raw_agreement: n ? r4(j.filter((x, i) => x === p[i]).length / n) : null, kappa: r4(kappa(j, p)), kappa95: bootKappa(j, p),
    prevalence: { judge_match: share(judge), panel_match: share(panel) }, cant_tell: { judge: judge.filter((x) => x === 'cant-tell').length, panel: panel.filter((x) => x === 'cant-tell').length } };
}

/** Inverse-probability-weighted population agreement beside the raw stratified agreement. */
export function weightedAgreement(judge: readonly MatchVerdict[], panel: readonly MatchVerdict[], weights: readonly number[]): WeightedAgreement {
  const { j, p } = encodePair(judge, panel);
  const n = j.length;
  const W = weights.reduce((s, w) => s + w, 0);
  const share = (xs: readonly MatchVerdict[]) => (W > 0 ? r4(xs.reduce((s, x, i) => s + (x === 'match' ? weights[i]! : 0), 0) / W) : null);
  const agree = W > 0 ? r4(j.reduce((s, x, i) => s + (x === p[i] ? weights[i]! : 0), 0) / W) : null;
  return { n, weight_sum: r4(W) ?? 0, raw_agreement: agree, kappa: r4(weightedKappa(j, p, weights)), kappa95: bootWeightedKappa(j, p, weights),
    prevalence: { judge_match: share(judge), panel_match: share(panel) } };
}

/**
 * Judge false-positive and false-negative rates against decided panel labels (raw and IPW).
 * Following score.ts, judge cant-tell counts as not-match (no catch credit), so judge === 'match' is positive.
 */
export function errorRates(judge: readonly MatchVerdict[], panel: readonly MatchVerdict[], weights: readonly number[]): ErrorRates {
  let tp = 0, fp = 0, fn = 0, tn = 0, wtp = 0, wfp = 0, wfn = 0, wtn = 0;
  for (let i = 0; i < panel.length; i++) {
    const pv = panel[i]!, jv = judge[i]!, w = weights[i]!;
    if (pv === 'cant-tell') continue;
    if (pv === 'match') {
      if (jv === 'match') { tp++; wtp += w; } else { fn++; wfn += w; }
    } else {
      if (jv === 'match') { fp++; wfp += w; } else { tn++; wtn += w; }
    }
  }
  return { tp, fp, fn, tn, fpr: fp + tn ? r4(fp / (fp + tn)) : null, fnr: fn + tp ? r4(fn / (fn + tp)) : null,
    ipw_fpr: wfp + wtn ? r4(wfp / (wfp + wtn)) : null, ipw_fnr: wfn + wtp ? r4(wfn / (wfn + wtp)) : null };
}

const diff = (a: number | null, b: number | null) => (a === null || b === null ? null : r4(a - b));
const spread = (xs: Array<number | null>) => {
  const v = xs.filter((x): x is number => x !== null);
  return v.length >= 2 ? r4(Math.max(...v) - Math.min(...v)) : null;
};

export interface ArmCheck extends Agreement {
  cell: string;
  arm: string;
  labelled: number;
  short: boolean;
  ipw: WeightedAgreement;
  cant_tell_drop: CantTellDrop;
  errors: ErrorRates;
  parity: ArmParity;
  pass: boolean;
  reason: string;
  located_only: Agreement;
  flag: string | null;
}

export interface JudgeCheck {
  judge: string;
  panel: string[];
  pooled: Agreement;
  pooled_ipw: WeightedAgreement;
  cant_tell_drop: CantTellDrop;
  errors: ErrorRates;
  parity: JudgeParity;
  arms: ArmCheck[];
  enough: boolean;
  items: number;
  labelled: number;
  missing_labels: number;
  flags: string[];
  notes: string[];
}

/** Labels from at least two families came back for the item, so the panel's label is not cant-tell by default. */
const quorum = (votes: Array<{ model: string; verdict: MatchVerdict | null }>) => new Set(votes.filter((v) => v.verdict).map((v) => family(v.model))).size >= 2;
const itemWeight = (x: Sampled) => {
  const p = x.sample_prob ?? 1;
  if (!(p > 0 && p <= 1)) fail(x.key + ' has invalid sample_prob ' + JSON.stringify(p));
  return 1 / p;
};

/** Scores a sample against the judge's rulings and the panel's labels (JudgeRow rows whose judge is the labeller). */
export function scoreCheck(samples: Sample[], judgeRows: JudgeRow[], labelRows: JudgeRow[], o: { min?: number; perArm?: number; bar?: number; maxDrop?: number } = {}): JudgeCheck[] {
  const min = o.min ?? MIN_OUTPUTS, perArm = o.perArm ?? PER_ARM_MIN, bar = o.bar ?? KAPPA_BAR, maxDrop = o.maxDrop ?? MAX_CANT_TELL_DROP;
  const labels = new Map<string, Map<string, MatchVerdict>>();
  for (const r of labelRows) {
    const k = findingKey(r, r.finding);
    const m = labels.get(k) ?? new Map<string, MatchVerdict>();
    if (m.has(r.judge)) fail('two labels by ' + r.judge + ' for ' + k);
    labels.set(k, m.set(r.judge, r.verdict));
  }
  const verdicts = judgeIndex(judgeRows);
  return samples.map((s) => {
    let missing = 0;
    const rows = s.items.map((x) => {
      const votes = s.panel.map((model) => ({ model, verdict: labels.get(x.key)?.get(model) ?? null }));
      missing += votes.filter((v) => v.verdict === null).length;
      return { ...x, weight: itemWeight(x), judge: (verdicts.get(x.key) ?? fail(x.key + ' has no judge row')).verdict, panel: majority(votes), labelled: quorum(votes) };
    });
    const allJ = rows.map((r) => r.judge), allP = rows.map((r) => r.panel), allW = rows.map((r) => r.weight);
    const pooled = agreement(allJ, allP);
    const pooled_ipw = weightedAgreement(allJ, allP, allW);
    const judgeDrop = cantTellDrop(allP, maxDrop);
    const judgeErrors = errorRates(allJ, allP, allW);
    const rawArms = [...new Set([...(s.arms ?? []), ...rows.map(armOf)])].sort().map((a) => {
      const rs = rows.filter((r) => armOf(r) === a);
      const rj = rs.map((r) => r.judge), rp = rs.map((r) => r.panel), rw = rs.map((r) => r.weight);
      const enc = encodePair(rj, rp);
      const ag = agreement(rj, rp);
      const ipw = weightedAgreement(rj, rp, rw);
      const drop = cantTellDrop(rp, maxDrop);
      const errors = errorRates(rj, rp, rw);
      const rawK = kappa(enc.j, enc.p);
      const ipwK = weightedKappa(enc.j, enc.p, rw);
      const rawOk = rawK !== null && rawK >= bar - 1e-12;
      const ipwOk = ipwK !== null && ipwK >= bar - 1e-12;
      const labelled = rs.filter((r) => r.labelled).length;
      const short = labelled < perArm;
      const kappaPart = rawOk && ipwOk ? 'raw kappa ' + ag.kappa + ' and IPW kappa ' + ipw.kappa + ' >= ' + bar
        : rawOk ? 'raw kappa ' + ag.kappa + ' >= ' + bar + ', IPW kappa ' + (ipw.kappa ?? 'undefined') + ' < ' + bar
        : ipwOk ? 'raw kappa ' + (ag.kappa ?? 'undefined') + ' < ' + bar + ', IPW kappa ' + ipw.kappa + ' >= ' + bar
        : ag.kappa === null && ipw.kappa === null ? 'kappa undefined: every item in one category'
        : 'raw kappa ' + (ag.kappa ?? 'undefined') + ' and IPW kappa ' + (ipw.kappa ?? 'undefined') + ' < ' + bar;
      const dropPart = !drop.pass && drop.rate !== null ? 'cant-tell drop ' + (drop.rate * 100).toFixed(1) + '% > ' + (maxDrop * 100).toFixed(0) + '%' : null;
      const reason = short ? labelled + ' labelled outputs, fewer than ' + perArm : dropPart ? dropPart + '; ' + kappaPart : kappaPart;
      const pass = !short && drop.pass && rawOk && ipwOk;
      const loc = rs.filter((r) => r.located !== false);
      const located_only = agreement(loc.map((r) => r.judge), loc.map((r) => r.panel));
      const low = located_only.kappa === null || located_only.kappa < bar - 1e-12;
      const flag = located_only.n >= LOCATED_FLAG_N && low ? a + ': kappa on located findings alone is ' + (located_only.kappa ?? 'undefined') + ' with n ' + located_only.n + ', under ' + bar : null;
      return { cell: a.split('/')[0]!, arm: a.split('/')[1]!, ...ag, labelled, short, ipw, cant_tell_drop: drop, errors, pass, reason, located_only, flag };
    });
    const byKey = new Map(rawArms.map((a) => [a.cell + '/' + a.arm, a]));
    const arms: ArmCheck[] = rawArms.map((a) => {
      const plain = a.arm !== 'plain' ? byKey.get(a.cell + '/plain') : undefined;
      return {
        ...a,
        parity: {
          vs_plain: plain ? { ref: plain.cell + '/plain', fpr_delta: diff(a.errors.fpr, plain.errors.fpr), fnr_delta: diff(a.errors.fnr, plain.errors.fnr),
            ipw_fpr_delta: diff(a.errors.ipw_fpr, plain.errors.ipw_fpr), ipw_fnr_delta: diff(a.errors.ipw_fnr, plain.errors.ipw_fnr) } : null,
          vs_pooled: { fpr_delta: diff(a.errors.fpr, judgeErrors.fpr), fnr_delta: diff(a.errors.fnr, judgeErrors.fnr),
            ipw_fpr_delta: diff(a.errors.ipw_fpr, judgeErrors.ipw_fpr), ipw_fnr_delta: diff(a.errors.ipw_fnr, judgeErrors.ipw_fnr) },
        },
      };
    });
    const parity: JudgeParity = {
      max_fpr_gap: spread(arms.map((a) => a.errors.fpr)),
      max_fnr_gap: spread(arms.map((a) => a.errors.fnr)),
      max_ipw_fpr_gap: spread(arms.map((a) => a.errors.ipw_fpr)),
      max_ipw_fnr_gap: spread(arms.map((a) => a.errors.ipw_fnr)),
    };
    const labelled = rows.filter((r) => r.labelled).length;
    return { judge: s.judge, panel: s.panel, pooled, pooled_ipw, cant_tell_drop: judgeDrop, errors: judgeErrors, parity, arms, enough: labelled >= min, items: rows.length, labelled, missing_labels: missing, flags: arms.flatMap((x) => (x.flag ? [x.flag] : [])), notes: s.notes };
  });
}

/** cells.json with judge_check filled per arm: pass only when the arm passed, its judge had enough outputs and judge cant-tell drop stayed within 15%. */
export function withJudgeCheck(cells: CellConfig[], checks: JudgeCheck[]): CellConfig[] {
  return cells.map((c) => ({ ...c, judge_check: Object.fromEntries(c.arms.map((arm) => {
    const ch = checks.find((x) => x.arms.some((a) => a.cell === c.id && a.arm === arm));
    const a = ch?.arms.find((x) => x.cell === c.id && x.arm === arm);
    return [arm, a ? (a.pass && ch!.enough && ch!.cant_tell_drop.pass ? 'pass' : 'fail') : c.judge_check[arm]];
  }).filter(([, v]) => v)) }));
}

function main(argv: string[]): Promise<number> | number {
  const cmd = argv[0];
  const f = new Map<string, string[]>();
  for (let i = 1; i < argv.length; i += 2) f.set(argv[i]!, [...(f.get(argv[i]!) ?? []), argv[i + 1] ?? fail(argv[i] + ' needs a value')]);
  const one = (k: string) => f.get(k)?.[0] ?? fail('judge-check needs ' + k);
  if (cmd === 'score') {
    const samples = (JSON.parse(readFileSync(one('--sample'), 'utf8')) as { samples: Sample[] }).samples;
    const checks = scoreCheck(samples, readJsonl<JudgeRow>(one('--judge')), (f.get('--labels') ?? fail('judge-check needs --labels')).flatMap((p) => readJsonl<JudgeRow>(p)));
    if (f.has('--write-cells')) writeFileSync(one('--write-cells'), JSON.stringify(withJudgeCheck(JSON.parse(readFileSync(one('--cells'), 'utf8')) as CellConfig[], checks), null, 2) + '\n');
    console.log(JSON.stringify({ record: 'review-proven-bugs-judge-check', note: 'checked by a model panel, not people; panel labels family-weighted (R138) with 4th provider family (HA217 B1); raw and IPW kappa >= 0.6 and panel cant-tell drop <= 15%', checks }, null, 2));
    return 0;
  }
  if (cmd === 'plan') {
    const cells = JSON.parse(readFileSync(one('--cells'), 'utf8')) as CellConfig[];
    for (const p of judgePlan(cells, judgeForCells(cells, f.get('--judge-model')?.[0]))) console.log(p.judge + ' judges ' + p.arms.join(', ') + '; panel ' + p.panel.join(', ') + '; needs ' + PER_ARM_MIN + ' labelled outputs per arm and ' + p.min_outputs + ' in all (' + p.per_arm_min + ' per arm reaches that evenly); samples ' + p.per_arm_target + ' per arm');
    return 0;
  }
  if (cmd !== 'sample' && cmd !== 'label') fail('usage: judge-check.ts plan|sample|label|score ... (see the file head)');
  const out = resolve(one('--out'));
  if (existsSync(out)) fail('--out ' + out + ' exists; give each run a new directory');
  mkdirSync(out, { recursive: true });
  if (cmd === 'sample') {
    const suitePath = one('--suite');
    const suite = loadSuite(suitePath);
    const cells = JSON.parse(readFileSync(one('--cells'), 'utf8')) as CellConfig[];
    const models = cellModels(cells);
    const pickJudge = judgeForCells(cells, f.get('--judge-model')?.[0]);
    const judgeOf = (cell: string) => pickJudge(models.get(cell) ?? fail('no cell ' + cell + ' in --cells'));
    const seed = Number(one('--seed'));
    const scope = f.get('--scope')?.[0] ?? 'located';
    if (scope !== 'located' && scope !== 'all') fail('--scope is located or all, not ' + JSON.stringify(scope));
    if (scope === 'all') {
      const { sessions: all, sources } = loadSources(f.get('--sessions') ?? fail('judge-check needs --sessions'), suite);
      const plan = judgePlan(cells, pickJudge);
      const planned = new Set(plan.flatMap((p) => p.arms));
      const skippedArms: Record<string, number> = {};
      const items = allItems(suite, all).filter((x) => planned.has(armOf(x)) || ((skippedArms[armOf(x)] = (skippedArms[armOf(x)] ?? 0) + 1), false));
      const samples = drawPilotSample(items, judgeOf, seed, { min: MIN_OUTPUTS, plan });
      const breaks = f.has('--breaks') ? readJsonl<BreakRow>(one('--breaks')) : null;
      const byKey = new Map(items.map((x) => [x.key, x]));
      const material = (u: Unit) => (u.kind === 'bug' ? bugMaterial(u, dirname(resolve(suitePath))) : cleanMaterial(u, breaks ?? fail(u.id + ' is a clean PR with sampled findings; give --breaks')));
      const build = (s: Sample, readers: string[], tag: string) => readers.flatMap((m) => buildPackets(suite, dirname(resolve(suitePath)), s.items.map((x) => byKey.get(x.key)!), () => m, seed, undefined, material)
        .map((p) => ({ ...p, id: tag + '-' + s.judge + '/' + p.id })));
      const judgePackets = samples.flatMap((s) => build(s, [s.judge], 'judge-check'));
      const packets = samples.flatMap((s) => build(s, s.panel, 'check'));
      writeFileSync(join(out, 'sample.json'), JSON.stringify({ record: 'review-proven-bugs-judge-sample', scope: 'all', seed, sources, skipped_arms: skippedArms, samples }, null, 2) + '\n');
      writeFileSync(join(out, 'judge-packets.jsonl'), judgePackets.map((p) => JSON.stringify(p)).join('\n') + (judgePackets.length ? '\n' : ''));
      writeFileSync(join(out, 'packets.jsonl'), packets.map((p) => JSON.stringify(p)).join('\n') + (packets.length ? '\n' : ''));
      for (const s of sources) console.log('source ' + s.label + ': ' + s.sessions + ' sessions, ' + s.findings + ' findings' + (Object.keys(s.skipped).length ? '; skipped, not in the suite: ' + Object.entries(s.skipped).map(([u, n]) => u + ' (' + n + ')').join(', ') : '') + (s.unanchored ? '; ' + s.unanchored + ' findings without a line range dropped' : ''));
      if (Object.keys(skippedArms).length) console.log('skipped findings from arms outside the plan: ' + Object.entries(skippedArms).map(([a, n]) => a + ' (' + n + ')').join(', '));
      for (const s of samples) {
        console.log(s.judge + ': ' + s.items.length + ' items (' + s.items.filter((x) => x.located).length + ' located), per-arm target ' + s.per_arm_target + ', panel ' + s.panel.join(', '));
        for (const a of s.arms ?? []) { const xs = s.items.filter((x) => armOf(x) === a); console.log('  ' + a + ': ' + xs.length + ' (' + xs.filter((x) => x.located).length + ' located)'); }
        if (s.notes.length) console.log('  notes: ' + s.notes.join('; '));
      }
      const cost = (ps: Packet[]) => ps.reduce((t, p) => t + worstFirstTurn(p), 0).toFixed(2);
      console.log(judgePackets.length + ' judge packets (worst-case first turns $' + cost(judgePackets) + '), ' + packets.length + ' panel packets ($' + cost(packets) + '). Nothing was sent.');
      return 0;
    }
    const located = judgeItems(suite, (f.get('--sessions') ?? fail('judge-check needs --sessions')).flatMap((p) => readJsonl<SessionRecord>(p)));
    const samples = drawSample(located, readJsonl<JudgeRow>(one('--judge')), judgeOf, seed, { min: MIN_OUTPUTS, perArm: PER_ARM_MIN, plan: judgePlan(cells, pickJudge) });
    const byKey = new Map(located.map((l) => [l.key, l]));
    const packets: Packet[] = samples.flatMap((s) => s.panel.flatMap((m) => buildPackets(suite, dirname(resolve(suitePath)), s.items.map((x) => byKey.get(x.key)!), () => m, seed).map((p) => ({ ...p, id: 'check-' + s.judge + '/' + p.id }))));
    writeFileSync(join(out, 'sample.json'), JSON.stringify({ record: 'review-proven-bugs-judge-sample', seed, samples }, null, 2) + '\n');
    writeFileSync(join(out, 'packets.jsonl'), packets.map((p) => JSON.stringify(p)).join('\n') + (packets.length ? '\n' : ''));
    for (const s of samples) console.log(s.judge + ': ' + s.items.length + ' items (' + s.items.filter((x) => x.stratum === 'match').length + ' match), per-arm target ' + s.per_arm_target + ', panel ' + s.panel.join(', ') + (s.notes.length ? '; ' + s.notes.join('; ') : ''));
    console.log(packets.length + ' panel packets; worst-case first turns $' + packets.reduce((t, p) => t + worstFirstTurn(p), 0).toFixed(2) + '. Nothing was sent.');
    return 0;
  }
  const packets = pendingPackets(readJsonl<Packet>(one('--packets')), (f.get('--skip-done') ?? []).flatMap((d) => readJsonl<ReadRow>(join(d, 'reads.jsonl'))));
  return runPackets(packets, { out, ledger: resolve(one('--ledger')), leaseUsd: Number(one('--lease-usd')), runId: one('--run-id'), concurrency: Number(f.get('--concurrency')?.[0] ?? 4), tag: 'panel' }).then((r) => {
    writeFileSync(join(out, 'run.json'), JSON.stringify({ version: 1, run_id: one('--run-id'), packets: packets.length, usd: r.usd, failed: r.failed, stopped: r.stopped, cache_read_share: r.cache_read_share, cache_read_share_first_10: r.cache_read_share_first_10, packets_sha256: sha256(readFileSync(one('--packets'))) }, null, 2) + '\n');
    console.log(packets.length + ' panel packets, $' + r.usd.toFixed(2) + ', ' + r.failed + ' without labels' + (r.stopped ? '; stopped: ' + r.stopped : ''));
    return r.stopped || r.failed ? 3 : 0;
  });
}

if (import.meta.main) {
  Promise.resolve().then(() => main(process.argv.slice(2))).then((c) => process.exit(c), (e) => {
    process.stderr.write('judge-check: ' + (e as Error).message + '\n');
    process.exit(e instanceof ScoreError ? 2 : 1);
  });
}
