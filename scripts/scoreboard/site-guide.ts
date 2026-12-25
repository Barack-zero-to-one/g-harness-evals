// Plain-English decision layer for the static site (docs/site/), consumed by build-site.ts.
//
// Everything here is derived from the benchmark rows build-site.ts compiles out of committed results files:
// the decision guide picks one row per engineering job by a stated rule, and every number in its text is formatted
// from that row or its neighbours, never typed. Wording that a reader sees by default is kept free of research
// shorthand (JARGON_TERMS); the exact statistical wording stays in the untouched `call` and `caveats` fields.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { SiteBenchmark, SiteBenchmarkRow } from './build-site.ts';

export const JARGON_TERMS: { name: string; re: RegExp }[] = [
  { name: 'effort-pinned', re: /effort-pinned/i },
  { name: 'within-N', re: /\bwithin-\d+\b/i },
  { name: 'dev · public', re: /\bdev\s*·\s*public\b/i },
  { name: 'arm', re: /\barms?\b/i },
  { name: 'cell', re: /\bcells?\b/i },
  { name: 'MDD', re: /\bMDD\b/ },
  { name: 'h2h', re: /\bh2h\b/i },
  { name: 'prereg', re: /\bprereg\b/i },
  { name: 'contended', re: /\bcontended\b/i },
  { name: 'Holm', re: /\bHolm\b/ },
  { name: 'NI p', re: /\bNI p\b/ },
];

export function findJargon(text: string): string[] {
  return JARGON_TERMS.filter((t) => t.re.test(text)).map((t) => t.name);
}

export interface SiteDecision {
  id: string;
  job: string;
  job_hint: string;
  benchmark_id: string;
  row_id: string;
  pick: string;
  /** setup: the pick is a model and harness. technique: the finding is a practice, measured on the setups named. */
  kind: 'setup' | 'technique';
  headline: string;
  pick_note: string | null;
  glance: string;
  /** The one limit a reader should carry away even from the collapsed row. */
  limit: string;
  stats: { label: string; value: string; detail: string }[];
  why: string;
  alternatives: { when: string; use: string; numbers: string; row_id: string | null }[];
  watch_out: string[];
  rule: string;
  tested: string;
  report: string;
  /** A published correction that changed a number shown in this pick. */
  correction: { label: string; path: string } | null;
  /** The disclosure line printed in full on the pick: the project the pick itself is about. */
  disclosure: string | null;
  /** Other disclosure subjects named in the pick or its alternatives; the page links their lines. */
  also_disclosed: string[];
}

export interface SitePrinciple {
  n: number;
  /** Action-first wording for the page; `title` and `why` stay the source document's own words. */
  plain: string;
  plain_why: string;
  title: string;
  why: string;
  anchor: string;
}

export interface BenchmarkPlain {
  name: string;
  question: string;
  answer: string;
  how: string;
  limits: string[];
  settings: string;
  score_label: string;
  cost_label: string;
  /** 'try' plots cost per try, for a test that has no solved tasks to divide by. The default is cost per solved task. */
  cost_basis?: 'try';
  count_label?: string;
  count_detail?: string;
  secondary_label?: string;
  secondary_detail?: string;
}

export interface MemoryGuideItem {
  /** The situation, then what we measured in it. */
  when: string;
  found: string;
  source: string;
  url: string;
  benchmark_id: string | null;
}
export interface MemoryGuide {
  title: string;
  file: MemoryGuideItem[];
  gbrain: MemoryGuideItem[];
  foot: string;
}

const REPO_ROOT = resolve(import.meta.dir, '../..');
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export const fmtPct = (v: number): string => (v * 100).toFixed(1) + '%';
export const fmtPts = (v: number): string => (v >= 0 ? '+' : '-') + Math.abs(v * 100).toFixed(1);
export const fmtUsd = (v: number): string => '$' + v.toFixed(v < 0.1 ? 3 : 2);
export const fmtTimes = (v: number): string => v.toFixed(2) + 'x';
export const fmtTime = (s: number): string => (s < 90 ? `${Math.round(s)} s` : `${(s / 60).toFixed(1)} min`);
const pctRange = (ci: [number, number]): string => `${fmtPct(ci[0])} to ${fmtPct(ci[1])}`;
const usdRange = (ci: [number, number]): string => `${fmtUsd(ci[0])} to ${fmtUsd(ci[1])}`;
const timesRange = (ci: [number, number]): string => `${fmtTimes(ci[0])} to ${fmtTimes(ci[1])}`;
const ptsRange = (ci: [number, number]): string => `${fmtPts(ci[0])} to ${fmtPts(ci[1])}`;

const MODEL_FULL: Record<string, string> = { 'Opus 5.5': 'Claude Opus 5.5' };
export const modelFull = (m: string): string => MODEL_FULL[m] ?? m;
export const setupLabel = (r: Pick<SiteBenchmarkRow, 'harness' | 'model'>): string => `${r.harness} + ${modelFull(r.model)}`;

export function testedMonth(runId: string): string {
  const m = /(?:^|-)(\d{4})-(\d{2})(?:-|$)/.exec(runId);
  if (!m) throw new Error(`site-guide: no year and month in run id ${runId}`);
  return `${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** Research shorthand to plain engineering English, for text shown by default. The source string is never changed. */
export function plainify(s: string): string {
  return s
    .replace(/\s*\((?:[\d.]+ to [\d.]+|[\d.]+) at the first Holm step\)/g, '')
    .replace(/Holm non-inferiority p\s*=\s*/g, 'no-worse-than test p = ')
    .replace(/Holm-adjusted p\s*=?\s*/g, 'corrected p = ')
    .replace(/,?\s*Holm p\s*=?\s*(\d+(?:\.\d+)?)/g, ', p = $1 after correcting for multiple comparisons')
    .replace(/\beffort-pinned at high effort\b/g, 'with the same high reasoning effort')
    .replace(/\beffort-pinned: high\b/g, 'same high reasoning effort for every harness')
    .replace(/\bnot effort-pinned\b/g, 'not matched on reasoning effort')
    .replace(/\beffort-pinned\b/g, 'matched on reasoning effort')
    .replace(/\bwithin-(\d+)\b/g, 'within $1 points')
    .replace(/\bpreregistered\b/g, 'planned before the run')
    .replace(/\bh2h\b/gi, 'head-to-head')
    .replace(/so time per trial is contended/g, 'so each try ran slower than it would alone')
    .replace(/\bcontended\b/g, 'slowed by sharing a machine')
    .replace(/\bin every cell\b/g, 'in every setup')
    .replace(/\bIncomplete cell\b/g, 'Incomplete setup')
    .replace(/\bCell verdicts\b/g, 'Per-setup verdicts')
    .replace(/\bcells\b(?!-)/g, 'setups')
    .replace(/\bcell\b(?!-)/g, 'setup')
    .replace(/\bCells\b(?!-)/g, 'Setups')
    .replace(/\bCell\b(?!-)/g, 'Setup')
    .replace(/\barms\b(?!-)/g, 'setups')
    .replace(/\barm\b(?!-)/g, 'setup')
    .replace(/\btrials\b(?!-)/g, 'tries')
    .replace(/\btrial\b(?!-)/g, 'try')
    .replace(/\bTrials\b(?!-)/g, 'Tries')
    .replace(/\bpts\b/g, 'points')
    .replace(/\bsafety_stop marker\b/g, 'safety-stop marker')
    .replace(/\s+/g, ' ')
    .trim();
}

const andList = (xs: string[]): string => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const names = (s: string): string => andList(s.split(', ').map((x) => modelFull(x.trim())));

function plainClause(c: string): string {
  let m: RegExpExecArray | null;
  if ((m = /^behind (.+)$/.exec(c))) return `Clearly lower pass rate than ${names(m[1]!)}`;
  if ((m = /^ahead of (.+)$/.exec(c))) return `Clearly higher pass rate than ${names(m[1]!)}`;
  if (c === 'not compared') return 'Shown for reference, not part of a planned comparison';
  if ((m = /^can't tell apart from (.+)$/.exec(c))) return `Too close to call against ${names(m[1]!)}`;
  if ((m = /^within (\d+) points of (.+)$/.exec(c))) return `Keeps up with ${names(m[2]!)} (pass rate no more than ${m[1]} points lower)`;
  if ((m = /^at most (\d+) points ahead of (.+)$/.exec(c))) return `${m[2]!.includes(',') ? `${names(m[2]!)} each stay` : `${names(m[2]!)} stays`} within ${m[1]} points of it`;
  if ((m = /^interval only, not tested \(vs (.+)\)$/.exec(c))) return `No planned comparison with ${names(m[1]!)}; compare the ranges`;
  if ((m = /^cheaper per trial than (.+)$/.exec(c))) return `Costs less per try than ${names(m[1]!)}`;
  if ((m = /^costs more per trial than (.+)$/.exec(c))) return `Costs more per try than ${names(m[1]!)}`;
  if ((m = /^cost per trial: can't tell apart from (.+)$/.exec(c))) return `Cost per try too close to call against ${names(m[1]!)}`;
  return plainify(c);
}

function capStopInconclusive(r: SiteBenchmarkRow): { stops: string; total: string; rate: string; p: string } | null {
  const text = r.caveats.join(' ');
  if (!/\bcap stops?\b/i.test(text)) return null;
  const total = /of (\d+) trials scored/.exec(text);
  const m = /counting those (\d+) cap stops as fails drops [A-Za-z0-9 ()-]+ to ([\d.]+)%[^;]*?Holm non-inferiority p\s*=\s*([\d.]+),\s*inconclusive/i.exec(text);
  if (!total || !m) {
    if (/inconclusive/i.test(text)) throw new Error(`site-guide: ${r.id} mentions inconclusive cap stops but caveat wording did not match parser`);
    return null;
  }
  return { total: total[1]!, stops: m[1]!, rate: m[2]!, p: m[3]! };
}

/** The one-line verdict a reader sees for a row. Rows with a structured comparison get a full sentence. */
export function plainCall(r: SiteBenchmarkRow, peers?: SiteBenchmarkRow[]): string {
  const v = r.vs_baseline;
  if (v) {
    const what = v.metric_label;
    const range = v.ci95 ? ` (95% range ${ptsRange(v.ci95)})` : '';
    const clear = v.ci95 ? v.ci95[0] > 0 || v.ci95[1] < 0 : false;
    const cost = v.cost_ratio !== null ? `, at ${fmtTimes(v.cost_ratio)} the ${v.cost_label}` : '';
    const lead = !v.ci95 || clear
      ? `${upperFirst(what)} ${fmtPts(v.delta)} points against ${v.baseline_label}`
      : `No clear change in ${what} against ${v.baseline_label}: ${fmtPts(v.delta)} points`;
    return `${lead}${range}${cost}${v.note ? `. ${v.note}` : ''}`;
  }
  if (/baseline/.test(r.call)) return 'Comparison baseline';
  if (/^descriptive/.test(r.call)) return 'Shown for reference (one try per task)';
  let out = r.call.split('; ').map(plainClause).join('. ');
  const cap = capStopInconclusive(r);
  if (cap) {
    out = out.replace(/^Keeps up with ([^(]+)/, 'Keeps up with $1on scored tries ');
    out += `; ${cap.stops} of ${cap.total} tries hit the spending cap, and counting them as fails drops it to ${cap.rate}% and makes the verdict inconclusive (no-worse-than test p = ${cap.p})`;
  } else if (peers && /^at most \d+ points ahead of /.test(r.call)) {
    const flagged = peers
      .filter((o) => o.id !== r.id && new RegExp(`\\b${o.harness.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}\\b`).test(r.call))
      .map((o) => ({ harness: o.harness, cap: capStopInconclusive(o) }))
      .filter((x): x is { harness: string; cap: NonNullable<ReturnType<typeof capStopInconclusive>> } => x.cap !== null);
    if (flagged.length) {
      out += ` on scored tries (${flagged.map((x) => `${x.harness} is inconclusive if its ${x.cap.stops} spending-cap stops count as fails`).join('; ')})`;
    }
  }
  return out;
}

const lowerFirst = (t: string): string => t.charAt(0).toLowerCase() + t.slice(1);
const upperFirst = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);

function need<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null) throw new Error(`site-guide: ${what}`);
  return v;
}
const bench = (bs: SiteBenchmark[], id: string): SiteBenchmark => need(bs.find((b) => b.id === id), `benchmark ${id} missing`);
const row = (b: SiteBenchmark, id: string): SiteBenchmarkRow => need(b.rows.find((r) => r.id === id), `${b.id}: row ${id} missing`);
const priced = (rows: SiteBenchmarkRow[]): (SiteBenchmarkRow & { usd_per_solved: number })[] =>
  rows.filter((r): r is SiteBenchmarkRow & { usd_per_solved: number } => typeof r.usd_per_solved === 'number');
const maxBy = <T>(xs: T[], f: (x: T) => number): T => need(xs.reduce<T | null>((a, x) => (a === null || f(x) > f(a) ? x : a), null), 'empty selection');
const minBy = <T>(xs: T[], f: (x: T) => number): T => maxBy(xs, (x) => -f(x));
const caveat = (b: SiteBenchmark, re: RegExp): string => need(b.caveats.find((c) => re.test(c)), `${b.id}: no caveat matching ${re}`);
const disclosureLine = (ds: string[], re: RegExp): string => need(ds.find((d) => re.test(d)), `no disclosure matching ${re}`).replace(/^Disclosure:\s*/, '');

const passDetail = (r: SiteBenchmarkRow): string =>
  `${r.pass_ci95 ? `95% range ${pctRange(r.pass_ci95)}, ` : ''}${r.passes} of ${r.scored} tries` +
  (typeof r.original_pass_rate === 'number' ? `. Regraded after a published correction; first published as ${fmtPct(r.original_pass_rate)}` : '');
const costDetail = (r: SiteBenchmarkRow, fallback: string): string => (r.usd_per_solved_ci95 ? `95% range ${usdRange(r.usd_per_solved_ci95)}` : fallback);
const numbers = (r: SiteBenchmarkRow, unit = 'per solved task', rate = 'pass rate'): string =>
  `${fmtPct(r.pass_rate)} ${rate}${r.usd_per_solved !== null ? `, ${fmtUsd(r.usd_per_solved)} ${unit}` : ''}`;

function designLimit(b: SiteBenchmark): string {
  const d = b.design;
  const gap = need(d.detectable_gap_pts, `${b.id}: detectable gap`);
  const same = need(d.same_everywhere, `${b.id}: same_everywhere`);
  const tasks = need(d.tasks, `${b.id}: tasks`);
  const easy = same * 3 >= tasks ? ` ${same} of the ${tasks} tasks came out the same for every setup, so only the rest can separate them.` : '';
  return `These are public practice tasks, not a held-back test set.${easy} This test could not reliably detect pass-rate gaps smaller than ${gap[0].toFixed(1)} to ${gap[1].toFixed(1)} points, depending on the pair compared. A smaller gap can be real and still be missed.`;
}

const shipBlocked = (r: SiteBenchmarkRow): boolean => r.caveats.some((c) => /before shipping/.test(c));
function foldingLimits(b: SiteBenchmark): string[] {
  const harness = need(b.rows[0], 'folding rows').harness;
  const later = b.rows.filter((r) => r.vs_baseline && shipBlocked(r));
  const cap = need(/([\d,]+)-token input cap/.exec(caveat(b, /input cap/)), 'folding: cap')[1];
  const topUp = need(/(\d+)-trial top-up/.exec(caveat(b, /top-up/)), 'folding: top-up size')[1];
  return [
    `Measured only on ${harness}, with input deliberately capped at ${cap} tokens. Other harnesses and full context windows were not tested.`,
    ...(later.length
      ? [`The model-called compaction tool scored better still, but ${harness} could not yet rebuild a turn in progress, so the test applied each compaction with a workaround. It was also tested on ${later.map((r) => modelFull(r.model)).join(' and ')} only.`]
      : []),
    `${topUp} tries that never ran were rerun after the results were in, a change the report discloses. The report's worst-case bounds without them reach the same decisions.`,
  ];
}

const gapLimitShort = (b: SiteBenchmark): string => {
  const g = need(b.design.detectable_gap_pts, `${b.id}: detectable gap`);
  return `Can miss pass-rate gaps under ${g[0].toFixed(1)} to ${g[1].toFixed(1)} points`;
};
/** Cost per solved task with charges for blocked and timed-out calls and for replaced first attempts included (the report's all-stages ledger column), mapped by setup id from results/analysis-cost-with-replaced/analysis.json. */
function neonBilled(b: SiteBenchmark, root: string): { usd: Map<string, number>; calls: string } {
  const c = caveat(b, /all-stages ledger billed cost per solve/);
  const anaPath = join(root, dirname(b.report), 'results/analysis-cost-with-replaced/analysis.json');
  const ana = JSON.parse(readFileSync(anaPath, 'utf8')) as {
    cells: { id: string; cost: { usd_total: number; usd_reserved: number; solves: number } }[];
  };
  const byId = new Map<string, number>();
  for (const cell of ana.cells) {
    if (!(cell.cost.solves > 0)) throw new Error(`site-guide: ${b.id}: ${cell.id} has no solves in ${anaPath}`);
    const billed = (cell.cost.usd_total + cell.cost.usd_reserved) / cell.cost.solves;
    if (!Number.isFinite(billed)) throw new Error(`site-guide: ${b.id}: non-finite billed cost for ${cell.id}`);
    byId.set(cell.id, billed);
  }
  const usd = new Map<string, number>();
  for (const r of b.rows) {
    usd.set(r.id, need(byId.get(r.id), `${b.id}: billed cost missing for ${r.id} in ${anaPath}`));
  }
  return {
    usd,
    calls: need(/\((\d+) zero-usage/.exec(c), `${b.id}: blocked call count`)[1]!,
  };
}
const triesPerTask = (b: SiteBenchmark, r: SiteBenchmarkRow): number => Math.round(r.scored / need(b.design.tasks, `${b.id}: tasks`));
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six'];
const RANK_RULE = 'Among the setups on each model not clearly behind on pass rate that no other harness clearly undercuts on cost per solved task (see Methods), the one with the highest pass rate.';

function returnSetupMeta(setup: string): {
  headline: string;
  short: string;
  withLabel: string;
  baselineShort: string;
  whyLead: string;
  isNotes: boolean;
  isGstack: boolean;
} {
  if (/^Plain notes/.test(setup)) {
    return {
      headline: 'Keep plain Markdown project notes',
      short: 'plain notes',
      withLabel: 'with notes',
      baselineShort: 'no notes',
      whyLead: 'Telling the agent to record decisions, failed approaches and open work in plain Markdown files is what made the difference when it came back days later.',
      isNotes: true,
      isGstack: false,
    };
  }
  if (/^gbrain/.test(setup)) {
    return {
      headline: 'Use a memory database (gbrain)',
      short: 'gbrain memory database',
      withLabel: 'with gbrain',
      baselineShort: 'no memory',
      whyLead: 'Importing prior sessions into the gbrain memory database scored highest when returning to the repository days later.',
      isNotes: false,
      isGstack: false,
    };
  }
  if (/^gstack triggered/.test(setup)) {
    return {
      headline: 'Save and restore context with gstack',
      short: 'gstack save and restore',
      withLabel: 'with gstack',
      baselineShort: 'no memory',
      whyLead: 'Running gstack save and restore workflows between sessions scored highest when returning to the repository days later.',
      isNotes: false,
      isGstack: true,
    };
  }
  if (/^gstack installed/.test(setup)) {
    return {
      headline: 'Install gstack without a trigger',
      short: 'gstack installed',
      withLabel: 'with gstack installed',
      baselineShort: 'no memory',
      whyLead: 'Installing gstack without an explicit restore trigger scored highest when returning to the repository days later.',
      isNotes: false,
      isGstack: true,
    };
  }
  if (/^No memory/.test(setup)) {
    return {
      headline: 'Run without cross-session memory',
      short: 'no memory',
      withLabel: 'without memory',
      baselineShort: 'no memory',
      whyLead: 'None of the tested memory setups beat running without cross-session memory on full-pass rate.',
      isNotes: false,
      isGstack: false,
    };
  }
  return {
    headline: setup,
    short: setup,
    withLabel: `with ${setup}`,
    baselineShort: 'no memory',
    whyLead: `${setup} scored highest when returning to the repository days later.`,
    isNotes: false,
    isGstack: false,
  };
}

export function buildDecisions(bs: SiteBenchmark[], disclosures: string[], root = REPO_ROOT): SiteDecision[] {
  const out: Omit<SiteDecision, 'also_disclosed'>[] = [];

  // 1. Daily coding: the rank-1 setup with the highest pass rate in the fixed-model harness comparison.
  {
    const b = bench(bs, 'frontier-harness-2026-11');
    const rank1 = b.rows.filter((r) => r.rank === 1);
    const pick = maxBy(rank1, (r) => r.pass_rate);
    const sameModel = b.rows.filter((r) => r.model === pick.model);
    const cheapestSame = need(sameModel.find((r) => r.cheapest), 'daily coding: cheapest on model');
    const cheapest = minBy(priced(rank1), (r) => r.usd_per_solved);
    const fastest = minBy(b.rows.filter((r) => r.wall_median_s !== null), (r) => r.wall_median_s!);
    const behind = b.rows.filter((r) => /^behind /.test(r.call));
    const tie = pick.vs_cheapest?.ratio && pick.vs_cheapest.ci95
      ? `, with no clear cost difference from the cheapest harness on the same model (${fmtTimes(pick.vs_cheapest.ratio)} the cost of ${cheapestSame.harness}, 95% range ${timesRange(pick.vs_cheapest.ci95)})`
      : '';
    const lead = (pick.pass_rate - cheapest.pass_rate) * 100;
    const crossModel = cheapest.model !== pick.model
      ? ` The two models were not compared with each other here, so its ${lead.toFixed(1)}-point lead over ${setupLabel(cheapest)} is an observed difference with no head-to-head verdict. ${setupLabel(cheapest)} costs ${fmtTimes(cheapest.usd_per_solved / need(pick.usd_per_solved, 'pick cost'))} as much per solved task.`
      : '';
    const shootout = bench(bs, 'frontier-shootout-2026-11-tb');
    const elsewhere = (r: SiteBenchmarkRow): string => {
      const o = shootout.rows.find((x) => x.harness === r.harness && x.model === r.model && x.usd_per_solved !== null);
      return o ? ` in this test (${fmtPct(o.pass_rate)} and ${fmtUsd(o.usd_per_solved!)} in the 11-model test, a separate run with ${NUMBER_WORDS[triesPerTask(shootout, o)]} tries per task)` : '';
    };
    const fragile = (r: SiteBenchmarkRow): boolean => b.caveats.some((c) => c.startsWith(`${r.harness} on `) && /behind call depends on/.test(c) && /inconclusive/.test(c));
    const shared = /Trials ran (\d+) at a time per VM/.exec(b.caveats.find((c) => /Trials ran \d+ at a time/.test(c)) ?? '');
    const replaced = /leaving out the (\d+) outage runs a rerun replaced/.exec(b.caveats.find((c) => /outage runs a rerun replaced/.test(c)) ?? '');
    out.push({
      id: 'daily-coding',
      job: 'Daily coding agent',
      job_hint: 'Fix bugs and ship changes from the terminal',
      benchmark_id: b.id,
      row_id: pick.id,
      pick: setupLabel(pick),
      kind: 'setup',
      headline: setupLabel(pick),
      pick_note: null,
      glance: `${fmtPct(pick.pass_rate)} pass rate at ${fmtUsd(need(pick.usd_per_solved, 'pick cost'))} per solved task`,
      limit: gapLimitShort(b),
      stats: [
        { label: 'Pass rate', value: fmtPct(pick.pass_rate), detail: passDetail(pick) },
        { label: 'Cost per solved task', value: fmtUsd(pick.usd_per_solved!), detail: costDetail(pick, '') },
        { label: 'Typical time per try', value: fmtTime(need(pick.wall_median_s, 'pick time')), detail: `median, ${Math.round(pick.wall_median_s!)} seconds${shared ? `; rough, ${shared[1]} tries shared a machine` : ''}` },
      ],
      why: `Highest pass rate of the ${b.rows.length} model and harness pairs in our core coding comparison${tie}.${crossModel}`,
      alternatives: [
        { when: 'Cost matters most', use: setupLabel(cheapest), numbers: `${numbers(cheapest)}${elsewhere(cheapest)}`, row_id: cheapest.id },
        ...(fastest.id !== pick.id
          ? [{ when: 'Speed matters most', use: setupLabel(fastest), numbers: `${fmtTime(fastest.wall_median_s!)} per try, ${numbers(fastest)}`, row_id: fastest.id }]
          : []),
        ...b.rows.filter((r) => r.model !== pick.model && r.harness !== cheapest.harness && r.id !== fastest.id && r.vs_cheapest?.ratio && /^at most \d+ points ahead of /.test(r.call)).slice(0, 1).map((r) => ({
          when: `You already use ${r.harness}`,
          use: setupLabel(r),
          numbers: `${numbers(r)}, ${fmtTimes(r.vs_cheapest!.ratio!)} the cost of ${cheapest.harness} on the same model`,
          row_id: r.id,
        })),
        ...behind.map((r) => ({
          when: fragile(r) ? 'Weakest here' : 'Skip',
          use: setupLabel(r),
          numbers: `${fmtPct(r.pass_rate)} pass rate, ${lowerFirst(plainCall(r))}${fragile(r) ? '. That verdict turns into too close to call if provider refusals are removed or the outage reruns are classified the other way' : ''}`,
          row_id: r.id,
        })),
      ],
      watch_out: [
        designLimit(b),
        ...(replaced ? [`Cost per solved task leaves out ${replaced[1]} runs that hit a GitHub outage and were rerun. The report also gives the figure with all spend.`] : []),
        `Measured in ${b.design.tested} on ${[...new Set(b.rows.map((r) => modelFull(r.model)))].join(' and ')}, every harness installed as it ships, with no add-ons, at the same high reasoning effort.`,
      ],
      rule: RANK_RULE,
      tested: `${b.design.tested}, ${need(b.design.tasks, 'tasks')} public Terminal-Bench 2.1 tasks`,
      report: b.report,
      correction: null,
      disclosure: null,
    });
  }

  // 2. Lowest cost: the cheapest setup whose pass rate held up against Claude Opus 5.5 in the 11-model shootout.
  {
    const b = bench(bs, 'frontier-shootout-2026-11-tb');
    const reference = 'Claude Opus 5.5';
    const keptUp = priced(b.rows.filter((r) => r.model !== reference && /^(within \d+ points of|ahead of) /.test(r.call)));
    const referenceRows = priced(b.rows.filter((r) => r.model === reference));
    const heldUp = [...referenceRows, ...keptUp];
    const pick = minBy(heldUp, (r) => r.usd_per_solved);
    const ref = need(b.rows.find((r) => r.model === reference && r.harness === pick.harness), 'lowest cost: reference row');
    const floor = minBy(priced(b.rows), (r) => r.usd_per_solved);
    const top = maxBy(b.rows, (r) => r.pass_rate);
    const margin = need(b.rows.map((r) => /^within (\d+) points of /.exec(r.call)?.[1]).find((m) => m !== undefined), 'lowest cost: margin');
    out.push({
      id: 'lowest-cost',
      job: 'Lowest cost per solved task',
      job_hint: 'High-volume coding where the bill matters',
      benchmark_id: b.id,
      row_id: pick.id,
      pick: setupLabel(pick),
      kind: 'setup',
      headline: setupLabel(pick),
      pick_note: null,
      glance: pick.model === reference ? `${fmtUsd(pick.usd_per_solved)} per solved task on the reference model` : `${fmtUsd(pick.usd_per_solved)} per solved task, kept up with ${reference}`,
      limit: floor.id !== pick.id ? `The ${fmtUsd(floor.usd_per_solved)} setup (${fmtPct(floor.pass_rate)}) was not shown to keep up` : gapLimitShort(b),
      stats: [
        { label: 'Cost per solved task', value: fmtUsd(pick.usd_per_solved), detail: costDetail(pick, '') },
        { label: 'Pass rate', value: fmtPct(pick.pass_rate), detail: passDetail(pick) },
        { label: `${reference} in ${ref.harness}`, value: fmtUsd(need(ref.usd_per_solved, 'reference cost')), detail: `per solved task, ${fmtPct(ref.pass_rate)} pass rate` },
      ],
      why: `Cheapest of the ${keptUp.length} setups on other models whose pass rate held up against ${reference} (no more than ${margin} points lower in the same harness), and cheaper than ${pick.model === reference ? `the other ${referenceRows.length - 1}` : `all ${referenceRows.length}`} ${reference} setups, out of ${b.rows.length} setups across ${new Set(b.rows.map((r) => r.model)).size} models.`,
      alternatives: [
        ...(floor.id !== pick.id
          ? [{
              when: `You want the lowest price and can accept a pass rate not shown to keep up with ${reference}`,
              use: setupLabel(floor),
              numbers: `${fmtUsd(floor.usd_per_solved)} per solved task, ${fmtPct(floor.pass_rate)} pass rate, ${lowerFirst(plainCall(floor))}`,
              row_id: floor.id,
            }]
          : []),
        ...(top.id !== pick.id
          ? [{ when: 'You want the highest pass rate measured', use: setupLabel(top), numbers: numbers(top), row_id: top.id }]
          : []),
      ],
      watch_out: [
        plainify(caveat(b, /safety-filter stop counts as a fail/)),
        ...(() => {
          const flips = /go from within \d+ points to can't tell apart \(([^)]+)\)/.exec(b.caveats.find((c) => /With stopped trials left out/.test(c)) ?? '');
          const hit = flips?.[1]!.split(', ').some((it) => it.startsWith(`${pick.model} in `) && (/all three/.test(it) || it.includes(pick.harness)));
          return hit ? [`If tries stopped by a provider safety filter are left out, this setup's verdict against ${reference} changes from keeps up to too close to call.`] : [];
        })(),
        designLimit(b),
        ...(() => {
          const core = bench(bs, 'frontier-harness-2026-11');
          const o = core.rows.find((x) => x.harness === pick.harness && x.model === pick.model && x.usd_per_solved !== null);
          return o
            ? [`The fixed-model harness test, a separate run with ${NUMBER_WORDS[triesPerTask(core, o)]} tries per task, measured this same setup at ${fmtPct(o.pass_rate)} and ${fmtUsd(o.usd_per_solved!)}. Numbers from different tests do not line up exactly.`]
            : [];
        })(),
      ],
      rule: `Lowest cost per solved task among setups that either run ${reference} or passed the planned check that their pass rate is no more than ${margin} points below ${reference} in the same harness.`,
      tested: `${b.design.tested}, ${need(b.design.tasks, 'tasks')} public Terminal-Bench 2.1 tasks`,
      report: b.report,
      correction: null,
      disclosure: null,
    });
  }

  // 3. Gemini 4 Neon: the rank-1 harness on that model.
  {
    const b = bench(bs, 'gemini-neon-scoreboard-2026-12');
    const pick = need(b.rows.find((r) => r.rank === 1 && r.cheapest), 'neon: rank 1 row');
    const top = maxBy(b.rows, (r) => r.pass_rate);
    const dearest = maxBy(b.rows.filter((r) => r.vs_cheapest?.ratio), (r) => r.vs_cheapest!.ratio!);
    const stops = [...caveat(b, /safety_stop marker/).matchAll(/([A-Z][A-Za-z ]+?) (\d+)\/(\d+) = ([\d.]+)%/g)].map((m) => ({ harness: m[1]!.trim(), pct: Number(m[4]) }));
    const pickStop = need(stops.find((s) => s.harness === pick.harness), 'neon: safety-stop share for the pick');
    const lo = Math.min(...stops.map((s) => s.pct));
    const hi = Math.max(...stops.map((s) => s.pct));
    const ratio = (r: SiteBenchmarkRow): string =>
      r.vs_cheapest?.ratio && r.vs_cheapest.ci95 ? `${fmtTimes(r.vs_cheapest.ratio)} the cost of ${pick.harness} (95% range ${timesRange(r.vs_cheapest.ci95)})` : '';
    const capNote = b.caveats.find((c) => /lease-cap stops as fails/.test(c)) ?? '';
    const capStops = (r: SiteBenchmarkRow): string => {
      const n = new RegExp(`(\\d+) ${r.harness}[;,)]`).exec(capNote);
      const moved = new RegExp(`moving ${r.harness} to ([\\d.]+)%`).exec(capNote);
      return n && moved ? `. ${n[1]} of its tries stopped at a spending cap; counted as fails its pass rate is ${moved[1]}% and its verdict is inconclusive` : '';
    };
    const billed = neonBilled(b, root);
    const billedOf = (r: SiteBenchmarkRow): number => need(billed.usd.get(r.id), `neon: billed cost for ${r.id}`);
    const billedLow = minBy(b.rows, billedOf);
    const billedFlip = billedLow.id !== pick.id;
    out.push({
      id: 'gemini-neon',
      job: 'Coding on Gemini 4 Neon',
      job_hint: 'You have chosen Gemini and need a harness',
      benchmark_id: b.id,
      row_id: pick.id,
      pick: setupLabel(pick),
      kind: 'setup',
      headline: setupLabel(pick),
      pick_note: null,
      glance: `${fmtUsd(need(pick.usd_per_solved, 'neon cost'))} per solved task, cheapest of ${b.rows.length} harnesses`,
      limit: billedFlip
        ? `${pickStop.pct.toFixed(1)}% of tries hit safety blocks; worst-case cost favours ${billedLow.harness}`
        : `Gemini's safety filter blocked a request in ${pickStop.pct.toFixed(1)}% of its tries`,
      stats: [
        { label: 'Cost per solved task', value: fmtUsd(pick.usd_per_solved!), detail: `${costDetail(pick, '')}${costDetail(pick, '') ? '; ' : ''}${fmtUsd(billedOf(pick))} if every blocked or timed-out call and every replaced first attempt is charged in full (upper bound)` },
        { label: 'Pass rate', value: fmtPct(pick.pass_rate), detail: passDetail(pick) },
        { label: 'Typical time per try', value: fmtTime(need(pick.wall_median_s, 'neon time')), detail: `median, ${Math.round(pick.wall_median_s!)} seconds` },
      ],
      why: `Lowest cost per solved task of the ${b.rows.length} harnesses we ran on Gemini 4 Neon, and its pass rate ${lowerFirst(plainCall(pick))}. That cost counts metered token use. Our meter also set aside a full charge for ${billed.calls} calls that Gemini blocked or that timed out with no usage reported${billedFlip ? `; if every one of them is charged in full and replaced first attempts are added, an upper bound and not Google's bill, ${billedLow.harness} cost less` : ''}.`,
      alternatives: [
        ...(top.id !== pick.id ? [{ when: 'You want the highest pass rate measured', use: setupLabel(top), numbers: `${numbers(top)}, ${ratio(top)}`, row_id: top.id }] : []),
        ...(billedFlip
          ? [{
              when: 'You budget for the worst case, every blocked or timed-out call charged in full',
              use: setupLabel(billedLow),
              numbers: `${fmtUsd(billedOf(billedLow))} per solved task at that upper bound (${pick.harness}: ${fmtUsd(billedOf(pick))}), ${numbers(billedLow)} on metered use`,
              row_id: billedLow.id,
            }]
          : []),
        ...(dearest.id !== top.id ? [{ when: 'Most expensive here', use: setupLabel(dearest), numbers: `${numbers(dearest)}, ${ratio(dearest)}${capStops(dearest)}`, row_id: dearest.id }] : []),
      ],
      watch_out: [
        `Gemini's safety filter blocked at least one request in ${lo.toFixed(1)}% to ${hi.toFixed(1)}% of tries on every harness (${pickStop.pct.toFixed(1)}% on ${pick.harness}). A blocked try that does not recover counts as a failed try.`,
        `The ${fmtUsd(pick.usd_per_solved!)} is metered token use. It leaves out ${billed.calls} calls that Gemini blocked or that timed out without reporting usage, which our meter set aside at the full reserved price. Charging all of them in full, and adding first attempts that were later rerun, is an upper bound, not Google's bill: ${b.rows.map((r) => `${fmtUsd(billedOf(r))} on ${r.harness}`).join(', ')} per solved task.`,
        designLimit(b),
      ],
      rule: 'The harness on Gemini 4 Neon not clearly behind on pass rate that no other harness clearly undercuts on cost per solved task (see Methods).',
      tested: `${b.design.tested}, ${need(b.design.tasks, 'tasks')} public Terminal-Bench 2.1 tasks`,
      report: b.report,
      correction: null,
      disclosure: null,
    });
  }

  // 4. PR code review: the setup that caught the most proven bugs.
  {
    const b = bench(bs, 'review-proven-bugs-2026-12');
    const pick = maxBy(b.rows, (r) => r.pass_rate);
    const v = pick.vs_baseline ?? null;
    const base = v ? row(b, v.baseline_id) : null;
    const isTold = /^Explicitly told/.test(pick.setup);
    const isInstalled = /^gstack installed/.test(pick.setup);
    const isPlainReview = /^Plain review/.test(pick.setup);
    const usesGstack = isTold || isInstalled;
    const reviewCmd = pick.harness === 'Codex' ? '$review' : '/review';
    const plainRows = b.rows.filter((r) => /^Plain review/.test(r.setup));
    const plainBest = maxBy(plainRows, (r) => r.pass_rate);
    const plainCheapest = minBy(priced(plainRows), (r) => r.usd_per_solved);
    const toldRows = b.rows.filter((r) => /^Explicitly told/.test(r.setup));
    const toldBest = toldRows.length ? maxBy(toldRows, (r) => r.pass_rate) : null;
    const reviewNumbers = (r: SiteBenchmarkRow): string => `${fmtPct(r.pass_rate)} of bugs caught, ${fmtUsd(need(r.usd_per_solved, 'review cost'))} per caught bug`;
    const installed = b.rows.find((r) => r.harness === pick.harness && r.model === pick.model && /installed/.test(r.setup) && r.id !== pick.id);
    const controls = need(/(\d+) of (\d+) clean control PRs contained real bugs/.exec(caveat(b, /clean control PRs/)), 'review: control PR counts');
    const guard = need(/(\d+) clean PRs left, fewer than the (\d+) the guard needs/.exec(b.rows.flatMap((r) => r.caveats).join(' ')), 'review: clean PR guard counts');
    const pickNote = isTold
      ? `told to run ${reviewCmd}, the review workflow in gstack (workflow skills for coding agents)`
      : isInstalled
        ? 'with gstack installed (workflow skills for coding agents), not named in the prompt'
        : isPlainReview
          ? 'plain review prompt with no review skill installed'
          : pick.setup;
    const limit = usesGstack && v?.cost_ratio !== null && v?.cost_ratio !== undefined
      ? `${fmtTimes(v.cost_ratio)} cost per catch; false alarms not judged; authors' own tool`
      : usesGstack
        ? "False alarms not judged; authors' own tool"
        : `Missed ${pick.scored - pick.passes} of ${pick.scored} bugs; false alarms not judged`;
    const glance = isTold && base
      ? `With gstack ${reviewCmd}: ${fmtPct(pick.pass_rate)} of proven bugs caught, ${fmtPct(base.pass_rate)} plain`
      : isInstalled && base
        ? `With gstack installed: ${fmtPct(pick.pass_rate)} of proven bugs caught, ${fmtPct(base.pass_rate)} plain`
        : `Plain review: ${fmtPct(pick.pass_rate)} of proven bugs caught at ${fmtUsd(need(pick.usd_per_solved, 'review cost'))}/bug`;
    const diffStat = v && base
      ? {
          label: v.delta > 0 && base.setup.startsWith('Plain review') ? 'Gain over a plain review' : `Difference vs ${v.baseline_label}`,
          value: `${fmtPts(v.delta)} points`,
          detail: `${v.ci95 ? `95% range ${ptsRange(v.ci95)}; ` : ''}${base.setup.startsWith('Plain review') ? 'plain review' : v.baseline_label} caught ${fmtPct(base.pass_rate)}`,
        }
      : {
          label: 'Typical time per review',
          value: fmtTime(need(pick.wall_median_s, 'review time')),
          detail: `median, ${Math.round(pick.wall_median_s!)} seconds`,
        };
    const costDetailText = base?.usd_per_solved !== null && base?.usd_per_solved !== undefined && v?.cost_ratio
      ? `${base.setup.startsWith('Plain review') ? 'plain review' : v.baseline_label}: ${fmtUsd(base.usd_per_solved)} (${fmtTimes(v.cost_ratio)})`
      : `${fmtUsd(pick.usd_per_trial)} per review session`;
    const whyLead = isTold && base
      ? `Telling ${pick.harness} to run the ${reviewCmd} workflow caught more real, test-proven bugs than a plain "review this pull request" prompt on the same model, across ${pick.scored} merged open-source pull requests.`
      : isInstalled && base
        ? `Running ${pick.harness} with gstack installed (not named in the prompt) caught the highest share of real, test-proven bugs across ${pick.scored} merged open-source pull requests (${fmtPct(pick.pass_rate)} against ${fmtPct(base.pass_rate)} for ${v!.baseline_label}).`
        : `A plain "review this pull request" prompt in ${pick.harness} caught the highest share of real, test-proven bugs across ${pick.scored} merged open-source pull requests (${fmtPct(pick.pass_rate)}).`;
    const costClause = v?.cost_ratio !== null && v?.cost_ratio !== undefined && base
      ? (() => {
          const slower = pick.wall_median_s !== null && base.wall_median_s !== null && pick.wall_median_s > base.wall_median_s;
          const timing = pick.wall_median_s !== null && base.wall_median_s !== null
            ? `, and a typical review took ${fmtTime(pick.wall_median_s)} against ${fmtTime(base.wall_median_s)}`
            : '';
          const intro = v.cost_ratio > 1
            ? (slower ? 'The extra catches are expensive and slow' : 'The extra catches cost more')
            : 'Cost per caught bug was lower';
          return ` ${intro}: ${fmtTimes(v.cost_ratio)} the cost per caught bug of ${v.baseline_label}${timing}.`;
        })()
      : '';
    const pickGuard = /clean PRs left/.test(pick.caveats.join(' '));
    out.push({
      id: 'code-review',
      job: 'Automated PR code review',
      job_hint: 'Catch real bugs before merge',
      benchmark_id: b.id,
      row_id: pick.id,
      pick: setupLabel(pick),
      kind: 'setup',
      headline: setupLabel(pick),
      pick_note: pickNote,
      limit,
      glance,
      stats: [
        { label: 'Proven bugs caught', value: fmtPct(pick.pass_rate), detail: `${pick.passes} of ${pick.scored} pull requests with a test-proven bug` },
        diffStat,
        { label: 'Cost per caught bug', value: fmtUsd(need(pick.usd_per_solved, 'review cost')), detail: costDetailText },
      ],
      why: `${whyLead}${costClause}`,
      alternatives: [
        ...(isPlainReview && toldBest && toldBest.id !== pick.id
          ? [{ when: 'You want the best result with the gstack review workflow', use: `${setupLabel(toldBest)}, told to run ${toldBest.harness === 'Codex' ? '$review' : '/review'}`, numbers: reviewNumbers(toldBest), row_id: toldBest.id }]
          : []),
        ...(plainBest.id !== pick.id
          ? [{ when: plainCheapest.id !== plainBest.id ? 'You want the most bugs caught by a plain review' : 'Review cost matters most', use: `${setupLabel(plainBest)}, plain review`, numbers: reviewNumbers(plainBest), row_id: plainBest.id }]
          : []),
        ...(plainCheapest.id !== plainBest.id && plainCheapest.id !== pick.id
          ? [{ when: 'Lowest cost per caught bug matters most', use: `${setupLabel(plainCheapest)}, plain review`, numbers: reviewNumbers(plainCheapest), row_id: plainCheapest.id }]
          : []),
        ...(installed ? [{ when: 'No measured gain', use: 'Installing the skill without telling the agent to run it', numbers: plainCall(installed), row_id: installed.id }] : []),
      ],
      watch_out: [
        `Even the best setup missed ${pick.scored - pick.passes} of ${pick.scored} proven bugs.`,
        ...(!pickGuard && pick.caveats[0] ? [plainify(pick.caveats[0])] : []),
        `The study's overall verdict is inconclusive: ${controls[1]} of the ${controls[2]} pull requests chosen as bug-free controls turned out to contain real bugs. That left ${guard[1]} clean ones, fewer than the ${guard[2]} the plan needed to judge false alarms.`,
      ],
      rule: 'The setup with the highest share of test-proven bugs caught.',
      tested: `${b.design.tested}, ${pick.scored} merged pull requests with a test-proven bug`,
      report: b.report,
      correction: null,
      disclosure: usesGstack ? disclosureLine(disclosures, /^gstack is/) : null,
    });
  }

  // 5. Team chat agent: among rank-1 setups on cost, the one with the highest pass rate.
  {
    const b = bench(bs, 'matrix-mu-2026-11');
    const rank1 = b.rows.filter((r) => r.rank === 1);
    const pick = maxBy(rank1, (r) => r.pass_rate);
    const sameModel = b.rows.filter((r) => r.model === pick.model);
    const cheapestSame = need(sameModel.find((r) => r.cheapest), 'team chat: cheapest on model');
    const dearest = maxBy(b.rows.filter((r) => r.vs_cheapest?.ratio), (r) => r.vs_cheapest!.ratio!);
    const otherModel = rank1.filter((r) => r.model !== pick.model);
    const otherModelCost = (r: SiteBenchmarkRow): string => {
      const low = need(b.rows.find((x) => x.model === r.model && x.cheapest), 'team chat: cheapest on the other model');
      return r.vs_cheapest?.ratio
        ? `no clear cost difference from ${low.harness} on the same model (${fmtTimes(r.vs_cheapest.ratio)} its cost on the tasks both ran${r.vs_cheapest.ci95 ? `, 95% range ${timesRange(r.vs_cheapest.ci95)}` : ''})`
        : 'the cheapest harness on that model';
    };
    const d = b.design;
    const noGap = b.rows.every((r) => /^(can't tell apart from|interval only)/.test(r.call));
    const quicker = sameModel.filter((r) => r.wall_median_s !== null && Math.round(r.wall_median_s) < Math.round(need(pick.wall_median_s, 'team time'))).length;
    const rigNote = b.caveats.find((c) => /Median time includes our rig starting and stopping/.test(c));
    const inTurn = new Map<string, number>(
      [...(/in-turn medians are in the [\d-]+ correction \(([^)]+)\)/.exec(rigNote ?? '')?.[1] ?? '').matchAll(/([A-Z][A-Za-z ]*?) ([\d.]+) s/g)].map((m) => [m[1]!, Number(m[2])]),
    );
    const turnOf = (r: SiteBenchmarkRow): number | undefined => inTurn.get(r.harness.replace(/ \(.*\)$/, ''));
    const pickTurn = turnOf(pick);
    const secs = (v: number): string => `${v.toFixed(1)} s`;
    const fasterInTurn = sameModel.filter((r) => r.id !== pick.id && pickTurn !== undefined && turnOf(r) !== undefined && turnOf(r)! < pickTurn);
    const speed = fasterInTurn.length
      ? `On speed, the published ${fmtTime(pick.wall_median_s!)} per try includes our test rig starting and stopping the harness. Counting only the time the harness was working on a task, ${fasterInTurn.map((r) => `${r.harness} took ${secs(turnOf(r)!)}`).join(' and ')} against ${secs(pickTurn!)} for ${pick.harness}. Time to a single reply was not measured`
      : quicker === 0
        ? `No harness on ${modelFull(pick.model)} was faster (${fmtTime(pick.wall_median_s!)} typical time per try)`
        : `${quicker} of ${sameModel.length} harnesses on ${modelFull(pick.model)} were faster`;
    const corrected = /^Corrected (\d{4}-\d{2}-\d{2}) \((docs\/corrections\/[^)]+)\)/.exec(b.caveats.find((c) => /^Corrected \d{4}-/.test(c)) ?? '');
    const correction = corrected && typeof pick.original_pass_rate === 'number' ? { label: `Correction of ${corrected[1]}`, path: corrected[2]! } : null;
    const higher = sameModel.filter((r) => r.pass_rate > pick.pass_rate).sort((x, y) => (x.usd_per_solved ?? 0) - (y.usd_per_solved ?? 0));
    const tie = pick.vs_cheapest?.ratio && pick.vs_cheapest.ci95
      ? `${fmtTimes(pick.vs_cheapest.ratio)} the cost of ${cheapestSame.harness}, 95% range ${timesRange(pick.vs_cheapest.ci95)}`
      : 'cheapest on its model';
    out.push({
      id: 'team-chat',
      job: 'Multi-user team chat agent',
      job_hint: 'One bot answering several people, with memory',
      benchmark_id: b.id,
      row_id: pick.id,
      pick: setupLabel(pick),
      kind: 'setup',
      headline: setupLabel(pick),
      pick_note: null,
      limit: 'Small test, no pass-rate difference confirmed',
      glance: `${fmtUsd(need(pick.usd_per_solved, 'team cost'))} per solved task, ${fmtTime(need(pick.wall_median_s, 'team time'))} per try`,
      stats: [
        { label: 'Cost per solved task', value: fmtUsd(pick.usd_per_solved!), detail: costDetail(pick, '') },
        { label: 'Pass rate', value: fmtPct(pick.pass_rate), detail: passDetail(pick) },
        { label: 'Typical time per try', value: fmtTime(pick.wall_median_s!), detail: `median, ${Math.round(pick.wall_median_s!)} seconds${rigNote ? ', including our test rig starting and stopping the harness' : ''}${pickTurn !== undefined ? `; ${secs(pickTurn)} of that is the harness working` : ''}` },
      ],
      why: `Each harness answered as the bot in a simulated company chat, with several people writing to it in turn. ${noGap ? 'None of the planned harness comparisons found a pass-rate difference, so choose on cost and speed. ' : ''}${pick.harness} shows no clear cost difference from the cheapest harness on ${modelFull(pick.model)} (${tie}). ${speed}.`,
      alternatives: [
        ...(cheapestSame.id !== pick.id
          ? [{
              when: `You want the lowest cost on ${modelFull(pick.model)}${fasterInTurn.some((r) => r.id === cheapestSame.id) ? ' or the least working time' : ''}`,
              use: setupLabel(cheapestSame),
              numbers: `${numbers(cheapestSame)}${turnOf(cheapestSame) !== undefined ? `, ${secs(turnOf(cheapestSame)!)} of working time per task` : ''}`,
              row_id: cheapestSame.id,
            }]
          : []),
        ...higher.map((r) => ({
          when: 'Higher pass-rate estimate, difference not confirmed',
          use: `${setupLabel(r)}${r.id === dearest.id ? ' at its default settings' : ''}`,
          numbers: `${numbers(r)}${r.vs_cheapest?.ratio ? `, ${fmtTimes(r.vs_cheapest.ratio)} the cost of ${cheapestSame.harness} on the same model${r.vs_cheapest.ci95 ? ` (95% range ${timesRange(r.vs_cheapest.ci95)})` : ''}` : ''}, ${fmtTime(need(r.wall_median_s, 'time'))} per try`,
          row_id: r.id,
        })),
        ...otherModel.slice(0, 1).map((r) => ({ when: `You run ${modelFull(r.model)}`, use: setupLabel(r), numbers: `${numbers(r)}, ${otherModelCost(r)}`, row_id: r.id })),
        ...(higher.some((r) => r.id === dearest.id)
          ? []
          : [{ when: 'Skip', use: `${setupLabel(dearest)} at its default settings`, numbers: `${fmtTimes(dearest.vs_cheapest!.ratio!)} the cost of the cheapest harness on the same model${dearest.vs_cheapest!.ci95 ? ` (95% range ${timesRange(dearest.vs_cheapest!.ci95)})` : ''}, ${fmtTime(need(dearest.wall_median_s, 'dearest time'))} per try`, row_id: dearest.id }]),
      ],
      watch_out: [
        `Small test: ${need(d.tasks, 'tasks')} public tasks, ${need(d.same_everywhere, 'same')} of which came out the same for every setup. It could not detect pass-rate gaps smaller than ${need(d.detectable_gap_pts, 'gap')[0].toFixed(1)} to ${d.detectable_gap_pts![1].toFixed(1)} points.`,
        'Each harness ran with its own default thinking settings, so these rows mix harness design with how hard the model was asked to think.',
        'No harness keeps one person\'s private notes out of another person\'s answer by itself. That takes access rules in the memory store: see the rule on private notes under "What makes a great harness".',
      ],
      rule: RANK_RULE,
      tested: `${b.design.tested}, ${need(d.tasks, 'tasks')} public multi-user tasks`,
      report: b.report,
      correction,
      disclosure: disclosureLine(disclosures, /QM is a project/),
    });
  }

  // 6. Long sessions under a context cap: lowest cost per solved issue among setups that can ship today.
  {
    const b = bench(bs, 'context-folding-2026-12');
    const blocked = shipBlocked;
    const pick = minBy(priced(b.rows.filter((r) => !blocked(r))), (r) => r.usd_per_solved);
    const v = need(pick.vs_baseline, 'folding: pick has no comparison');
    const base = row(b, v.baseline_id);
    const ratioText = (r: SiteBenchmarkRow): string => {
      const c = need(r.vs_baseline, `folding: ${r.id} has no comparison`);
      return `${fmtTimes(need(c.cost_ratio, 'folding ratio'))} the cost per solved issue of built-in compaction${c.cost_ratio_ci95 ? ` (95% range ${timesRange(c.cost_ratio_ci95)})` : ''}`;
    };
    const pairedText = (r: SiteBenchmarkRow): string => {
      const c = r.vs_baseline!;
      return typeof c.paired_rate === 'number' && typeof c.paired_baseline_rate === 'number'
        ? `${fmtPct(c.paired_rate)} per-task mean pass rate against ${fmtPct(c.paired_baseline_rate)} on the same issues`
        : `${fmtPct(r.pass_rate)} pooled pass rate against ${fmtPct(row(b, c.baseline_id).pass_rate)}`;
    };
    const sameTechnique = b.rows.filter((r) => r.vs_baseline && r.setup === pick.setup && r.id !== pick.id);
    const later = b.rows.filter((r) => r.vs_baseline && blocked(r));
    const holds = sameTechnique.length > 0 && sameTechnique.every((r) => need(r.vs_baseline!.cost_ratio_ci95, 'folding: ratio range')[1] < 1);
    out.push({
      id: 'long-sessions',
      job: 'Long sessions under a tight context cap',
      job_hint: 'Keep working when the context window fills up',
      benchmark_id: b.id,
      row_id: pick.id,
      pick: setupLabel(pick),
      kind: 'technique',
      headline: 'Fold old tool output by fixed rules',
      pick_note: `measured on ${[pick, ...sameTechnique].map(setupLabel).join(' and ')}, in place of built-in compaction. This is a technique result on one harness, not a harness comparison`,
      limit: `${pick.harness} only, input capped at ${need(/([\d,]+)-token input cap/.exec(caveat(b, /input cap/)), 'folding: cap')[1]} tokens`,
      glance: `${setupLabel(pick)}: ${fmtTimes(need(v.cost_ratio, 'folding ratio'))} the cost of built-in compaction`,
      stats: [
        { label: 'Cost per solved issue', value: fmtUsd(pick.usd_per_solved), detail: `built-in compaction: ${fmtUsd(need(base.usd_per_solved, 'folding base cost'))} (${fmtTimes(v.cost_ratio!)}${v.cost_ratio_ci95 ? `, 95% range ${timesRange(v.cost_ratio_ci95)}` : ''})` },
        { label: 'Pooled pass rate', value: fmtPct(pick.pass_rate), detail: `${pick.passes} of ${pick.scored} tries; built-in compaction: ${fmtPct(base.pass_rate)}` },
        { label: 'Pass-rate change', value: `${fmtPts(v.delta)} points`, detail: v.ci95 ? `95% range ${ptsRange(v.ci95)}: no clear change` : '' },
      ],
      why: `On ${setupLabel(pick)}, replacing ${pick.harness}'s built-in compaction with rule-based folding (old, finished tool output is folded into a short note the agent can reopen) cut the cost per solved issue without a clear change in pass rate${holds ? `, and the saving held on ${sameTechnique.map((r) => modelFull(r.model)).join(' and ')} too` : ''}. It is the cheapest tested setup you can ship today.`,
      alternatives: [
        ...sameTechnique.map((r) => ({
          when: `You run ${modelFull(r.model)}`,
          use: `${setupLabel(r)}, same rule-based folding`,
          numbers: `${ratioText(r)}, ${pairedText(r)}`,
          row_id: r.id,
        })),
        ...later.map((r) => ({
          when: 'Your harness can rebuild the current turn on demand',
          use: `${setupLabel(r)}, with a compaction tool the model calls when warned its context is nearly full`,
          numbers: `${ratioText(r)}, ${pairedText(r)} (${fmtPts(r.vs_baseline!.delta)} points${r.vs_baseline!.ci95 ? `, 95% range ${ptsRange(r.vs_baseline!.ci95)}` : ''})`,
          row_id: r.id,
        })),
      ],
      watch_out: foldingLimits(b),
      rule: 'Lowest cost per solved issue among the tested setups that need no harness change before production use.',
      tested: `${b.design.tested}, ${need(b.design.tasks, 'tasks')} real GitHub issues`,
      report: b.report,
      correction: null,
      disclosure: null,
    });
  }

  // 7. Returning to a repository: the setup with the highest full-pass rate.
  {
    const b = bench(bs, 'return-to-project-2026-12');
    const pick = maxBy(b.rows, (r) => r.pass_rate);
    const meta = returnSetupMeta(pick.setup);
    const none = need(b.rows.find((r) => r.harness === pick.harness && r.model === pick.model && r.setup === 'No memory'), 'return: no-memory row');
    const sameSetup = b.rows.filter((r) => r.setup === pick.setup && r.id !== pick.id);
    const plainNotesRows = b.rows.filter((r) => /^Plain notes/.test(r.setup) && r.id !== pick.id);
    const db = b.rows.filter((r) => /^gbrain/.test(r.setup) && r.setup !== pick.setup && r.id !== pick.id && r.vs_baseline);
    const cheapestToo = minBy(priced(b.rows), (r) => r.usd_per_solved).id === pick.id;
    const score = pick.secondary_metric;
    const noneScore = none.secondary_metric;
    const compareNone = none.id !== pick.id;
    const pickDisclosure = meta.isGstack
      ? disclosureLine(disclosures, /^gstack is/)
      : disclosureLine(disclosures, /^gbrain is/);
    out.push({
      id: 'return-to-repo',
      job: 'Returning to a repo days later',
      job_hint: 'Pick up where the last session left off',
      benchmark_id: b.id,
      row_id: pick.id,
      pick: setupLabel(pick),
      kind: 'technique',
      headline: meta.headline,
      pick_note: sameSetup.length
        ? `measured in ${[pick, ...sameSetup].map(setupLabel).join(' and ')}; ${setupLabel(pick)} scored highest. This is a technique result, not a harness comparison`
        : `measured in ${setupLabel(pick)}. This is a technique result, not a harness comparison`,
      glance: score && noneScore && compareNone
        ? `${setupLabel(pick)}: memory checks ${fmtPct(score.value)}, ${meta.baselineShort} ${fmtPct(noneScore.value)}`
        : compareNone
          ? `${setupLabel(pick)}: full passes ${fmtPct(pick.pass_rate)}, ${meta.baselineShort} ${fmtPct(none.pass_rate)}`
          : `${setupLabel(pick)}: full passes ${fmtPct(pick.pass_rate)}`,
      limit: codexSol(pick) ? 'Codex ran without its settings for this model; small test' : 'Small test, simulated days between sessions',
      stats: [
        ...(score
          ? [{ label: `Return score ${meta.withLabel}`, value: fmtPct(score.value), detail: `per-task mean of three memory checks passed, counted only when the bug is also fixed${score.ci95 ? `; 95% range ${pctRange(score.ci95)}` : ''}${noneScore && compareNone ? `; no memory: ${fmtPct(noneScore.value)}` : ''}` }]
          : []),
        { label: `Full passes ${meta.withLabel}`, value: fmtPct(pick.pass_rate), detail: `${pick.passes} of ${pick.scored} tries, pooled${compareNone ? `; no memory: ${none.passes} of ${none.scored}` : ''}` },
        { label: 'Cost per full pass', value: pick.usd_per_solved !== null ? fmtUsd(pick.usd_per_solved) : 'none', detail: cheapestToo ? 'lowest of the setups tested' : costDetail(pick, '') },
      ],
      why: `${meta.whyLead} A full pass means it fixed the bug and passed every memory check on the same try. The return score is the per-task mean share of three memory checks passed (failed approach avoided, decision followed, promise kept), counted only when the bug is also fixed.`,
      alternatives: [
        ...sameSetup.map((r) => ({ when: `You use ${r.harness}`, use: `${setupLabel(r)}, same ${meta.short}`, numbers: numbers(r, 'per full pass', 'full passes'), row_id: r.id })),
        ...(!meta.isNotes
          ? plainNotesRows.map((r) => ({ when: `You want plain Markdown notes in ${r.harness}`, use: `${setupLabel(r)}, plain notes`, numbers: numbers(r, 'per full pass', 'full passes'), row_id: r.id }))
          : []),
        ...db.map((r) => {
          const baseRow = b.rows.find((x) => x.id === r.vs_baseline?.baseline_id);
          const baseMeta = baseRow ? returnSetupMeta(baseRow.setup) : null;
          const baseLabel = baseMeta
            ? (baseMeta.isNotes ? 'notes' : baseMeta.short)
            : r.vs_baseline!.baseline_label;
          return {
            when: r.vs_baseline!.ci95 && r.vs_baseline!.ci95[1] < 0 ? 'Skip' : 'No measured gain',
            use: `A memory database (gbrain) instead of ${baseLabel} in ${r.harness}`,
            numbers: plainCall(r),
            row_id: r.id,
          };
        }),
      ],
      watch_out: [
        ...(codexSol(pick) ? [CODEX_SOL_FALLBACK] : []),
        `Small sealed test: ${need(b.design.tasks, 'tasks')} Python tasks, ${Math.round(pick.scored / b.design.tasks!)} tries each, so the ranges are wide.`,
        ...b.caveats.filter((c) => /auto-memory/.test(c)).map(plainify),
        ...(b.caveats.some((c) => /simulation clock/.test(c)) ? ['The days were simulated: three fresh sessions on a repository that had moved on, labelled day 1, day 3 and day 8, not real elapsed time.'] : []),
      ],
      rule: `The setup with the highest full-pass rate.${cheapestToo ? ' It also has the lowest cost per full pass.' : ''}`,
      tested: `${b.design.tested}, ${need(b.design.tasks, 'tasks')} sealed Python tasks`,
      report: b.report,
      correction: null,
      disclosure: pickDisclosure,
    });
  }

  return out.map((d) => ({ ...d, also_disclosed: alsoDisclosed(d, disclosures) }));
}

/** Who we must disclose a tie to, by the names a pick shows. The same subjects scripts/scoreboard/build.ts requires of a scoreboard run. */
const DISCLOSURE_SUBJECTS: [RegExp, string, RegExp][] = [
  [/openclaw/i, 'OpenClaw', /benefactor of OpenClaw/],
  [/hermes/i, 'Hermes', /investor in Hermes/],
  [/\bqm\b/i, 'QM', /^Disclosure: QM is/],
  [/\bgpt|openai|codex/i, 'OpenAI', /^Disclosure: OpenAI began/],
  [/particle/i, 'Particle', /investor in Particle/],
  [/gstack/i, 'gstack', /^gstack is/],
  [/gbrain/i, 'gbrain', /^gbrain is/],
];

/** The disclosure subjects named in a pick or its alternatives whose line the pick does not already print in full. */
function alsoDisclosed(d: Omit<SiteDecision, 'also_disclosed'>, lines: string[]): string[] {
  const named = [d.pick, d.headline, ...d.alternatives.map((a) => a.use)].join(' ; ');
  return DISCLOSURE_SUBJECTS
    .filter(([subject, , line]) => subject.test(named) && need(lines.find((l) => line.test(l)), `no disclosure matching ${line}`).replace(/^Disclosure:\s*/, '') !== d.disclosure)
    .map(([, name]) => name);
}

const overlapTop = (rows: SiteBenchmarkRow[]): { top: SiteBenchmarkRow; tied: number } => {
  const top = maxBy(rows, (r) => r.pass_rate);
  const floor = top.pass_ci95 ? top.pass_ci95[0] : top.pass_rate;
  return { top, tied: rows.filter((r) => r.id !== top.id && (r.pass_ci95 ? r.pass_ci95[1] : r.pass_rate) >= floor).length };
};
const costSpan = (rows: SiteBenchmarkRow[]): string => {
  const p = priced(rows);
  const lo = minBy(p, (r) => r.usd_per_solved);
  const hi = maxBy(p, (r) => r.usd_per_solved);
  return `${fmtUsd(lo.usd_per_solved)} (${setupLabel(lo)}) to ${fmtUsd(hi.usd_per_solved)} (${setupLabel(hi)})`;
};
const rank1ByModel = (b: SiteBenchmark): string =>
  [...new Set(b.rows.map((r) => r.model))]
    .map((m) => `${b.rows.filter((r) => r.model === m && r.rank === 1).map((r) => r.harness).join(' and ')} on ${modelFull(m)}`)
    .join('; ');
const settingsPlain = (b: SiteBenchmark): string => {
  if (/^effort-pinned: high/.test(b.effort_label)) return 'Every harness ran at the same high reasoning effort';
  if (/^shipped defaults/.test(b.effort_label)) return 'Each harness ran at its own default settings';
  return plainify(b.effort_label);
};
const sizeLine = (b: SiteBenchmark, what: string): string => {
  const models = new Set(b.rows.map((r) => r.model)).size;
  const harnesses = new Set(b.rows.map((r) => r.harness)).size;
  return `${b.rows.length} setups (${models} ${models === 1 ? 'model' : 'models'}, ${harnesses} ${harnesses === 1 ? 'harness' : 'harnesses'}) on ${b.design.tasks ?? 'the'} ${what}, ${b.design.tested}.`;
};

/** Several GPT-6.2 Sol studies ran a Codex that doesn't know the model: docs/corrections/2026-12-23. */
export const CODEX_SOL_FALLBACK = "The Codex version we used doesn't know GPT-6.2 Sol and ran it on generic fallback settings, so its results here could be too high or too low (corrected December 23, 2026).";
const codexSol = (r: SiteBenchmarkRow): boolean => r.harness === 'Codex' && r.model === 'GPT-6.2 Sol';

/** Both GPT-6.3 Astra runs used a Codex that doesn't know the model: docs/corrections/2026-12-23. */
const ASTRA_CODEX_WITHDRAWN = "We don't know yet, and we've withdrawn our advice to use Codex here. It ran a version (0.165.0) that doesn't know this model and fell back to generic settings, which may have helped or hurt it. As measured: ";

/** Plain-English card for one benchmark: the question, the answer with its numbers, how it ran, and its limits. */
export function benchmarkPlain(b: SiteBenchmark, root = REPO_ROOT): BenchmarkPlain {
  const base = { settings: settingsPlain(b), score_label: 'Pass rate', cost_label: 'Cost per solved task' };
  const gapLimit = (): string[] => (b.design.detectable_gap_pts ? [designLimit(b)] : []);
  switch (b.id) {
    case 'frontier-shootout-2026-11-tb': {
      const { top, tied } = overlapTop(b.rows);
      return {
        ...base,
        name: 'Coding: 11 models compared',
        question: 'Which model should a coding agent run, and does the harness change the answer?',
        answer: `The top is crowded: ${tied} of the other ${b.rows.length - 1} setups have pass-rate ranges that overlap the best one (${setupLabel(top)}, ${fmtPct(top.pass_rate)}). Cost separates them, from ${costSpan(b.rows)} per solved task.`,
        how: sizeLine(b, 'public Terminal-Bench 2.1 coding tasks'),
        limits: [plainify(caveat(b, /safety-filter stop counts as a fail/)), ...gapLimit()],
      };
    }
    case 'frontier-harness-2026-11': {
      const behind = b.rows.filter((r) => /^behind /.test(r.call));
      const guarded = b.rows.filter((r) => r.pass_guarded);
      return {
        ...base,
        name: 'Coding: harnesses on a fixed model',
        question: 'With the model held fixed, which harness solves more for less?',
        answer: `Lowest cost per solved task (none clearly cheaper on the same model): ${rank1ByModel(b)}. ${behind.length ? `${behind.map(setupLabel).join(' and ')} fell clearly behind on pass rate.` : 'No harness fell clearly behind in the planned pass-rate tests.'}${guarded.length ? ` ${guarded.map(setupLabel).join(' and ')} costs about the same but does not share first place, because its pass rate is clearly below the leader's on the tasks both ran.` : ''}`,
        how: sizeLine(b, 'public Terminal-Bench 2.1 coding tasks'),
        limits: gapLimit(),
      };
    }
    case 'frontier-shootout-2026-11-qm': {
      const qm = need(b.rows.find((r) => r.harness === 'QM'), 'qm row');
      return {
        ...base,
        name: 'Coding: QM added',
        question: 'Does the QM harness keep up with the others on coding tasks?',
        answer: `Yes on pass rate: QM solved ${fmtPct(qm.pass_rate)} on ${modelFull(qm.model)}, and it ${lowerFirst(plainCall(qm))}. It cost ${fmtUsd(need(qm.usd_per_solved, 'qm cost'))} per solved task${qm.vs_cheapest?.ratio ? `, ${fmtTimes(qm.vs_cheapest.ratio)} the cheapest harness on the same model` : ''}.`,
        how: sizeLine(b, 'public Terminal-Bench 2.1 coding tasks'),
        limits: [plainify(need(b.lead.match(/QM's trials ran [^.]+\./), 'qm timing sentence')[0]), ...gapLimit()],
      };
    }
    case 'frontier-shootout-2026-11-fresh': {
      const lo = minBy(b.rows, (r) => r.pass_rate);
      const hi = maxBy(b.rows, (r) => r.pass_rate);
      return {
        ...base,
        cost_label: 'Cost per solved issue',
        name: 'Coding: fresh GitHub issues',
        question: 'Do the model results hold on recent GitHub issues the models are unlikely to have seen?',
        answer: `All ${b.rows.length} frontier models landed between ${fmtPct(lo.pass_rate)} and ${fmtPct(hi.pass_rate)}. None of the other ${b.rows.length - 1} was separated from Claude Opus 5.5 in the planned comparisons, and they were not compared with each other. Cost was not close: ${costSpan(b.rows)} per solved issue.`,
        how: sizeLine(b, 'GitHub issues from July 2026'),
        limits: gapLimit(),
      };
    }
    case 'matrix-mu-2026-11': {
      const dear = maxBy(b.rows.filter((r) => r.vs_cheapest?.ratio), (r) => r.vs_cheapest!.ratio!);
      return {
        ...base,
        name: 'Team chat: harnesses compared',
        question: 'Which harness makes the best chat agent for a team, answering several people in turn?',
        answer: `Pass rates could not be told apart, so compare cost and speed. Lowest cost per solved task (none clearly cheaper on the same model): ${rank1ByModel(b)}. ${setupLabel(dear)} cost ${fmtTimes(dear.vs_cheapest!.ratio!)} the cheapest harness on the same model.`,
        how: sizeLine(b, 'public multi-user tasks'),
        limits: ['Each harness ran with its own default thinking settings, so rows mix harness design with how hard the model was asked to think.', ...gapLimit()],
      };
    }
    case 'waterfall-frontier-2026-11': {
      const cheaper = b.rows
        .map((r) => ({ r, m: /^cheaper per trial than ([^;]+)/.exec(r.call) }))
        .filter((x) => x.m)
        .map((x) => `${x.r.harness} cost less per try than ${x.m![1]!.replace(/, /g, ' and ')} on ${modelFull(x.r.model)}`);
      return {
        ...base,
        name: 'Team chat: where the money goes',
        question: 'How much does the harness change the bill for the same model on team chat tasks?',
        answer: `Cost per solved task ran from ${costSpan(b.rows)}.${cheaper.length ? ` In the planned cost comparisons, ${cheaper.join('; ')}.` : ''} The report breaks each bill down by where the tokens went.`,
        how: sizeLine(b, 'public multi-user tasks'),
        limits: [
          ...(b.caveats.some((c) => /wall-time differences are confounded/.test(c)) ? ['Each setup ran alone on its own machine, so time differences may come from the machine, not the harness.'] : []),
          ...(b.caveats.some((c) => /not a held-out confirmation/.test(c)) ? ['These are public practice tasks, not a held-back test set.'] : []),
        ],
      };
    }
    case 'openclaw-2026-12-10-astra-refresh-2026-12': {
      const pick = need(b.rows.find((r) => r.rank === 1 && r.cheapest), 'astra refresh rank 1');
      const fastest = minBy(b.rows.filter((r) => r.wall_median_s !== null), (r) => r.wall_median_s!);
      const topPass = maxBy(b.rows, (r) => r.pass_rate);
      const anaPath = join(dirname(b.report), 'results/analysis/analysis.json');
      const ana = JSON.parse(readFileSync(join(root, anaPath), 'utf8')) as {
        cells: { id: string; cost: { usd_total: number; usd_reserved: number; solves: number } }[];
      };
      const billedById = new Map(ana.cells.map((c) => [c.id, (c.cost.usd_total + c.cost.usd_reserved) / c.cost.solves]));
      const safetyPath = join(dirname(b.report), 'results/safety-stops.json');
      const safety = JSON.parse(readFileSync(join(root, safetyPath), 'utf8')) as {
        cells: Record<string, { silent_in_text_refusal_trials: number; silent_in_text_refusals?: { task: string }[] }>;
        totals: { explicit_api_safety_stop_trials: number; silent_in_text_refusal_trials: number; charged_reservation_calls_merged: number };
      };
      const silentTasks = new Set(
        Object.values(safety.cells).flatMap((c) => (c.silent_in_text_refusals ?? []).map((r) => r.task)),
      ).size;
      const openclaw = b.rows.find((r) => r.harness === 'OpenClaw');
      return {
        ...base,
        name: 'Coding: GPT-6.3 Astra (OpenClaw & QM refresh)',
        question: 'Did OpenClaw 2026.12.10 or QM main@cca4ad07 catch Codex on GPT-6.3 Astra?',
        answer: `${ASTRA_CODEX_WITHDRAWN}${pick.harness} kept the lowest metered cost point estimate (${fmtUsd(need(pick.usd_per_solved, 'cost'))}, ${fmtPct(pick.pass_rate)} pass rate; cost ranges overlapped with both challengers). ${topPass.harness} had the highest pass-rate point estimate at ${fmtPct(topPass.pass_rate)} (${fmtUsd(need(topPass.usd_per_solved, 'cost'))}) and was fastest at ${fmtTime(need(fastest.wall_median_s, 'time'))} per try${openclaw ? `; ${openclaw.harness} solved ${fmtPct(openclaw.pass_rate)} at ${fmtUsd(need(openclaw.usd_per_solved, 'openclaw cost'))} with zero out-of-memory kills` : ''}. Neither challenger showed a clear pass-rate win over ${pick.harness}, and no harness was clearly cheaper than another.`,
        how: sizeLine(b, 'public Terminal-Bench 2.1 coding tasks'),
        limits: [
          `Explicit API safety stops hit ${safety.totals.explicit_api_safety_stop_trials} tries, and auditing full transcripts found ${safety.totals.silent_in_text_refusal_trials} silent in-text refusals across ${silentTasks} biology and cryptography tasks in all three harnesses, including ${pick.harness} (an observed shift from zero silent refusals in ${pick.harness} on December 12).`,
          `Cost per solved task is metered token use. It leaves out ${safety.totals.charged_reservation_calls_merged} unfinished streams that our meter charged in full; counting them gives an upper bound of ${b.rows.map((r) => `${fmtUsd(need(billedById.get(r.id), 'astra refresh billed'))} on ${r.harness}`).join(', ')}.`,
          ...gapLimit(),
        ],
      };
    }
    case 'gpt-6.3-astra-scoreboard-2026-12': {
      const pick = need(b.rows.find((r) => r.rank === 1 && r.cheapest), 'astra rank 1');
      const fastest = minBy(b.rows.filter((r) => r.wall_median_s !== null), (r) => r.wall_median_s!);
      const behind = b.rows.filter((r) => /^behind /.test(r.call));
      const anaPath = join(dirname(b.report), 'results/analysis/analysis.json');
      const ana = JSON.parse(readFileSync(join(root, anaPath), 'utf8')) as {
        cells: { id: string; cost: { usd_total: number; usd_reserved: number; solves: number } }[];
      };
      const billedById = new Map(ana.cells.map((c) => [c.id, (c.cost.usd_total + c.cost.usd_reserved) / c.cost.solves]));
      const safetyPath = join(dirname(b.report), 'results/safety-stops.json');
      const safety = JSON.parse(readFileSync(join(root, safetyPath), 'utf8')) as {
        cells: Record<string, { silent_in_text_refusal_trials: number; silent_in_text_refusals?: { task: string }[] }>;
        totals: { explicit_api_safety_stop_trials: number; silent_in_text_refusal_trials: number; charged_reservation_calls_merged: number };
      };
      const topPass = maxBy(b.rows, (r) => r.pass_rate);
      const silentHarnesses = Object.values(safety.cells).filter((c) => c.silent_in_text_refusal_trials > 0).length;
      const silentTasks = new Set(
        Object.values(safety.cells).flatMap((c) => (c.silent_in_text_refusals ?? []).map((r) => r.task)),
      ).size;
      const tiedCost = b.rows.find(
        (r) => r.id !== pick.id && r.vs_cheapest?.ci95 != null && r.vs_cheapest.ci95[0] <= 1 && r.vs_cheapest.ci95[1] >= 1,
      );
      const passLead = topPass.id === pick.id
        ? `led on pass rate (${fmtPct(pick.pass_rate)})`
        : `posted a ${fmtPct(pick.pass_rate)} pass rate (highest was ${topPass.harness} at ${fmtPct(topPass.pass_rate)})`;
      return {
        ...base,
        name: 'Coding: GPT-6.3 Astra',
        question: 'Which harness should you run GPT-6.3 Astra in?',
        answer: `${ASTRA_CODEX_WITHDRAWN}${pick.harness} ${passLead} and ${tiedCost ? `tied ${tiedCost.harness} on` : 'led on'} metered cost per solved task (${fmtUsd(need(pick.usd_per_solved, 'cost'))}). ${behind.length} of ${b.rows.length - 1} other harnesses fell clearly behind on pass rate; ${fastest.harness} was fastest at ${fmtTime(need(fastest.wall_median_s, 'time'))} per try (${fmtPct(fastest.pass_rate)}, ${fmtUsd(need(fastest.usd_per_solved, 'cost'))}).`,
        how: sizeLine(b, 'public Terminal-Bench 2.1 coding tasks'),
        limits: [
          `Explicit API safety stops hit ${safety.totals.explicit_api_safety_stop_trials} tries, while auditing full transcripts found ${safety.totals.silent_in_text_refusal_trials} silent in-text refusals across ${silentTasks} biology and cryptography tasks, all in the ${silentHarnesses} non-${pick.harness} harnesses.`,
          `Cost per solved task is metered token use. It leaves out ${safety.totals.charged_reservation_calls_merged} unfinished streams that our meter charged in full; counting them gives an upper bound of ${b.rows.map((r) => `${fmtUsd(need(billedById.get(r.id), 'astra billed'))} on ${r.harness}`).join(', ')}.`,
          ...gapLimit(),
        ],
      };
    }
    case 'gemini-neon-scoreboard-2026-12': {
      const pick = need(b.rows.find((r) => r.rank === 1 && r.cheapest), 'neon rank 1');
      const top = maxBy(b.rows, (r) => r.pass_rate);
      return {
        ...base,
        name: 'Coding: Gemini 4 Neon',
        question: 'Which harness should you run Gemini 4 Neon in?',
        answer: `${pick.harness} was cheapest at ${fmtUsd(need(pick.usd_per_solved, 'cost'))} per solved task (${fmtPct(pick.pass_rate)} pass rate)${(() => {
          const billed = neonBilled(b, root);
          const low = minBy(b.rows, (r) => need(billed.usd.get(r.id), 'billed cost'));
          return low.id !== pick.id ? ` on metered token use. If every blocked or timed-out call is charged in full and replaced first attempts are added, an upper bound, ${low.harness} was cheapest (${fmtUsd(billed.usd.get(low.id)!)} against ${fmtUsd(need(billed.usd.get(pick.id), 'billed cost'))})` : '';
        })()}. ${top.harness} had the highest pass rate, ${fmtPct(top.pass_rate)}, at ${fmtUsd(need(top.usd_per_solved, 'cost'))}.${b.rows.some((r) => /^behind /.test(r.call)) ? '' : ' No harness fell clearly behind on pass rate.'}`,
        how: sizeLine(b, 'public Terminal-Bench 2.1 coding tasks'),
        limits: [
          'Gemini\'s safety filter blocked at least one request in more than 5% of tries on every harness. A blocked try that does not recover counts as a failed try.',
          (() => {
            const billed = neonBilled(b, root);
            return `Cost per solved task is metered token use. It leaves out ${billed.calls} calls that Gemini blocked or that timed out without reporting usage. Charging all of them in full, and adding first attempts that were later rerun, is an upper bound, not Google's bill: ${b.rows.map((r) => `${fmtUsd(need(billed.usd.get(r.id), 'billed cost'))} on ${r.harness}`).join(', ')}.`;
          })(),
          ...gapLimit(),
        ],
      };
    }
    case 'return-to-project-2026-12': {
      const pick = maxBy(b.rows, (r) => r.pass_rate);
      const meta = returnSetupMeta(pick.setup);
      const none = need(b.rows.find((r) => r.harness === pick.harness && r.model === pick.model && r.setup === 'No memory'), 'none row');
      const dbBeatNotes = b.rows.some((r) => {
        if (!/^gbrain/.test(r.setup) || !r.vs_baseline?.ci95 || r.vs_baseline.ci95[0] <= 0) return false;
        const base = b.rows.find((x) => x.id === r.vs_baseline!.baseline_id);
        return base ? returnSetupMeta(base.setup).isNotes : false;
      });
      const dbSummary = dbBeatNotes
        ? ' A memory database beat plain notes in at least one harness.'
        : ' A memory database did not beat the notes in either harness.';
      const leadSentence = none.id !== pick.id
        ? `${meta.headline}. ${setupLabel(pick)} went from ${fmtPct(none.pass_rate)} full passes with no memory to ${fmtPct(pick.pass_rate)} ${meta.withLabel}.${dbSummary}`
        : `${meta.headline}. ${setupLabel(pick)} reached ${fmtPct(pick.pass_rate)} full passes.`;
      return {
        ...base,
        score_label: 'Pooled full-pass rate',
        cost_label: 'Cost per full pass',
        name: 'Memory: returning to a repo',
        question: 'What helps a coding agent pick up a repository again after days away?',
        answer: leadSentence,
        how: sizeLine(b, 'sealed Python tasks'),
        limits: [...(codexSol(pick) ? [CODEX_SOL_FALLBACK] : []), `Small sealed test: ${b.design.tasks} tasks, so the ranges are wide.`, ...b.caveats.filter((c) => /auto-memory/.test(c)).map(plainify)],
      };
    }
    case 'always-on-week-2026-11': {
      const gbrain = row(b, 'cc-opus-gbrain-week');
      const files = row(b, 'cc-opus-files-week');
      const none = row(b, 'cc-opus-bare-week');
      const all = (r: SiteBenchmarkRow): number => need(r.secondary_metric?.passes, `${r.id} every-check passes`);
      const tries = need(gbrain.secondary_metric?.scored, 'week tries');
      return {
        ...base,
        score_label: 'Memory checks passed',
        cost_label: 'Cost per simulated week',
        cost_basis: 'try',
        count_label: 'Checks passed',
        count_detail: `${gbrain.scored / tries} memory checks in each of ${tries} tries`,
        secondary_label: 'Every check passed',
        secondary_detail: 'tries that passed every required check, not only the memory ones',
        name: 'Memory: a week of team chat',
        question: 'Can an assistant use on Thursday what it heard in another conversation on Monday?',
        answer: `gbrain remembered more here. It passed ${gbrain.passes} of ${gbrain.scored} memory checks, against ${files.passes} for plain notes and ${none.passes} with no memory. Counting only tries that passed every required check, the gap is much smaller: ${all(gbrain)} of ${tries} with gbrain, ${all(files)} with notes and ${all(none)} with no memory. gbrain also cost more, ${fmtUsd(gbrain.usd_per_trial)} against ${fmtUsd(files.usd_per_trial)} per simulated week.`,
        how: `${b.rows.length} setups on ${need(b.design.tasks, 'week tasks')} public tasks, ${tries / b.design.tasks!} tries each, all on Claude Opus 5.5, ${b.design.tested}. The newer QM version ran in December 2026.`,
        limits: [
          'gbrain and plain notes were compared on one model in one harness, Claude Opus 5.5 in Claude Code, on 10 public tasks. gbrain saved every message by itself, while the notes setup had to choose what to write down.',
        ],
      };
    }
    case 'review-proven-bugs-2026-12': {
      const pick = maxBy(b.rows, (r) => r.pass_rate);
      const v = pick.vs_baseline ?? null;
      const basePass = v ? row(b, v.baseline_id) : null;
      const isTold = /^Explicitly told/.test(pick.setup);
      const isInstalled = /^gstack installed/.test(pick.setup);
      const cmd = pick.harness === 'Codex' ? '$review' : '/review';
      const pickDesc = isTold
        ? `${setupLabel(pick)} told to run gstack ${cmd}`
        : isInstalled
          ? `${setupLabel(pick)} with gstack installed`
          : `${setupLabel(pick)} with a plain review`;
      const installedGain = b.rows.some((r) => /^gstack installed/.test(r.setup) && r.vs_baseline?.ci95 && r.vs_baseline.ci95[0] > 0);
      const answer = basePass && basePass.usd_per_solved !== null && pick.usd_per_solved !== null
        ? `${pickDesc} caught ${fmtPct(pick.pass_rate)} of proven bugs against ${fmtPct(basePass.pass_rate)} for ${v!.baseline_label}, at ${fmtUsd(pick.usd_per_solved)} against ${fmtUsd(basePass.usd_per_solved)} per caught bug.${installedGain ? '' : ' Only installing the skill made no clear difference.'}`
        : `${pickDesc} caught ${fmtPct(pick.pass_rate)} of proven bugs at ${fmtUsd(need(pick.usd_per_solved, 'cost'))} per caught bug.${installedGain ? '' : ' Only installing the skill made no clear difference.'}`;
      return {
        ...base,
        score_label: 'Proven bugs caught',
        cost_label: 'Cost per caught bug',
        name: 'Code review: catching proven bugs',
        question: 'Which review setup catches the most real bugs in pull requests?',
        answer,
        how: sizeLine(b, 'merged open-source pull requests with a test-proven bug'),
        limits: (() => {
          const guard = /(\d+) clean PRs left, fewer than the (\d+) the guard needs/.exec(b.rows.flatMap((r) => r.caveats).join(' '));
          return [`The overall verdict is inconclusive: many of the pull requests chosen as bug-free controls contained real bugs${guard ? `, leaving ${guard[1]} clean ones, fewer than the ${guard[2]} the plan needed to judge false alarms` : ''}.`];
        })(),
      };
    }
    case 'context-folding-2026-12': {
      const pick = minBy(priced(b.rows), (r) => r.usd_per_solved);
      const v = need(pick.vs_baseline, 'folding comparison');
      const folds = b.rows.filter((r) => r.vs_baseline && !shipBlocked(r));
      return {
        ...base,
        score_label: 'Pooled pass rate',
        settings: 'Input deliberately capped at 64,000 tokens',
        cost_label: 'Cost per solved issue',
        name: 'Context: long sessions under a cap',
        question: 'When the context window is tight, what keeps a coding agent solving issues without wasting money?',
        answer: `Shrinking old tool output. Rule-based folding cut the cost per solved issue to ${folds.map((r) => `${fmtTimes(need(r.vs_baseline!.cost_ratio, 'ratio'))} on ${modelFull(r.model)}`).join(' and ')} of built-in compaction, with no clear change in pass rate. A compaction tool the model calls itself did better on ${modelFull(pick.model)} (${fmtTimes(need(v.cost_ratio, 'ratio'))} the cost, pass rate ${fmtPts(v.delta)} points on the issues both setups completed) but needs a harness change before production use.`,
        how: sizeLine(b, 'real GitHub issues'),
        limits: foldingLimits(b),
      };
    }
    default:
      return {
        ...base,
        name: b.short_title,
        question: b.title,
        answer: plainify(b.lead),
        how: sizeLine(b, 'tasks'),
        limits: gapLimit(),
      };
  }
}

/**
 * When a file is enough and when gbrain is worth trying, from published results only. Numbers from this repository
 * come from its committed results; gbrain-evals keeps its own data, so those findings are stated in words and linked.
 */
export function buildMemoryGuide(benchmarks: SiteBenchmark[], root: string): MemoryGuide {
  const back = bench(benchmarks, 'return-to-project-2026-12');
  const week = bench(benchmarks, 'always-on-week-2026-11');
  const lessons = JSON.parse(
    readFileSync(join(root, 'docs/benchmarks/2026-12-execution-memory/results/analysis/analysis.json'), 'utf8'),
  ) as { pooled_by_setup: Record<string, { pass_rate: number; usd_per_solved: number }> };
  const learned = (id: string): string => {
    const s = need(lessons.pooled_by_setup[id], `execution-memory setup ${id}`);
    return `${(s.pass_rate * 100).toFixed(2)}% of tries at ${fmtUsd(s.usd_per_solved)} per solved task`;
  };
  const full = (id: string): string => fmtPct(row(back, id).pass_rate);
  const heard = (id: string): string => String(row(week, id).passes);
  const here = 'https://github.com/garrytan/g-harness-evals/blob/main/';
  const evals = 'https://github.com/garrytan/gbrain-evals/blob/main/docs/benchmarks/';
  return {
    title: 'When to use gbrain, and when a file is enough',
    file: [
      {
        when: "One project's notes fit in it.",
        found: `Coming back to a repository, notes and gbrain tied in Claude Code (${full('cc-opus-files')} and ${full('cc-opus-gbrain')} full passes), and gbrain lost in Codex (${full('codex-sol-files')} against ${full('codex-sol-gbrain')}).`,
        source: 'Returning to a repo',
        url: here + back.report,
        benchmark_id: back.id,
      },
      {
        when: 'You want past lessons kept, and they fit in one read.',
        found: `A curated lessons file solved ${learned('lessons-file')}. gbrain solved ${learned('gbrain-candidate')}.`,
        source: 'Learning from past work',
        url: `${here}docs/benchmarks/2026-12-execution-memory/report.md`,
        benchmark_id: null,
      },
      {
        when: 'The question names the person or company it is about.',
        found: 'Plain file search already found nearly every answer, which left gbrain little to add.',
        source: 'Changing facts',
        url: `${evals}2026-11-23-weekly-outcome-line.md`,
        benchmark_id: null,
      },
    ],
    gbrain: [
      {
        when: 'An assistant has to remember days of chat.',
        found: `gbrain passed ${heard('cc-opus-gbrain-week')} of ${row(week, 'cc-opus-gbrain-week').scored} memory checks and plain notes ${heard('cc-opus-files-week')}, on one model in Claude Code.`,
        source: 'A week of team chat',
        url: here + week.report,
        benchmark_id: week.id,
      },
      {
        when: 'Questions are worded differently from the notes.',
        found: 'gbrain beat file search with Claude Opus 5.5 and particle-1. With Gemini 4 Neon and GPT-6.2 Sol there was no clear difference.',
        source: 'Personal notes',
        url: `${evals}2026-12-05-readme-refresh-v060806-live-recall.md`,
        benchmark_id: null,
      },
      {
        when: 'Some pages are private.',
        found: "gbrain kept pages marked private out of what the agent read. Plain files and plain Postgres didn't. gbrain cost several times more per task, and access for each person wasn't tested.",
        source: 'Private pages',
        url: `${evals}2026-12-05-readme-refresh-v060806-permissions.md`,
        benchmark_id: null,
      },
    ],
    foot: "These tests used different models and gbrain versions, so don't compare numbers between them. In the personal notes and private pages tests the agent saw more gbrain tools than a default Claude Code install gives it. gbrain is Garry Tan's own project.",
  };
}

/** The numbered principles in docs/harness-anatomy/ideal-harness.md: heading plus the opening sentence under it. */
/**
 * Action-first wording for each numbered principle in docs/harness-anatomy/ideal-harness.md, keyed by the source
 * heading so a reworded or reordered principle fails the build instead of silently keeping stale wording.
 */
const PRINCIPLE_PLAIN: Record<string, { plain: string; plain_why: string }> = {
  'Keep the static prompt lean, narrow the tool surface, and protect the prompt cache': {
    plain: 'Keep the fixed part of the prompt short, offer only the few tools the agent needs, and keep timestamps and file listings out of it',
    plain_why: 'Providers cache a prompt that stays the same. Every extra or changing token at the start is paid for again on each turn.',
  },
  'Start with plain markdown notes and a short owner card before adding a memory database': {
    plain: 'Give the agent plain Markdown notes and a short card about who it works for before you add a memory database',
    plain_why: 'For one project across several sessions, plain files matched or beat the memory database we tested.',
  },
  'Persist large tool outputs to disk and pair deterministic folding with model-directed compaction': {
    plain: 'Save long command output to a file, and fold old output into short notes the agent can reopen',
    plain_why: 'Long output pasted into the conversation fills the context window and breaks prompt caching.',
  },
  'Enforce critical rules with hooks or startup triggers, and never silently truncate rules files': {
    plain: 'If a rule must be followed, repeat it on every message with a hook or load it at startup, and never let a rules file be cut off silently',
    plain_why: '',
  },
  'Enforce per-person access control in the storage and retrieval layer': {
    plain: 'Keep one person\'s private notes out of another person\'s answers with access rules in the database, not instructions in the prompt',
    plain_why: 'Once private text is in front of the model, a prompt rule cannot reliably stop it from leaking.',
  },
  'Extract facts from passive team channels out of band': {
    plain: 'Record facts from busy team channels with a separate background step',
    plain_why: 'A correct access filter still returns nothing when the fact was never stored.',
  },
  'Gate expensive review loops explicitly, preserve reasoning knobs across turns, and isolate untrusted outputs': {
    plain: 'Run deep review only when you ask for it, keep the chosen reasoning level on every turn, and mark tool and web output as untrusted',
    plain_why: 'Deep review caught more real bugs but cost far more per review, so trigger it on purpose.',
  },
};

function rulePlacementSkillRates(root: string): { hermes: string; codex: string; openclaw: string } {
  const h10Path = join(root, 'docs/benchmarks/2026-11-20-h10-rule-placement-rerun/results/instruction-followed-h10.json');
  const h10 = JSON.parse(readFileSync(h10Path, 'utf8')) as {
    cells: { cell: string; followed: { rate: number } }[];
  };
  const rateOf = (cellId: string): string => {
    const c = need(h10.cells.find((x) => x.cell === cellId), `h10 skill cell ${cellId} missing`);
    return c.followed.rate === 1 ? '100%' : fmtPct(c.followed.rate);
  };
  return {
    hermes: rateOf('hermes-sol-gbrain-route-skill-mu-v031-dev'),
    codex: rateOf('codex-sol-gbrain-route-skill-mu-v031-dev'),
    openclaw: rateOf('openclaw-sol-gbrain-route-skill-mu-v031-dev'),
  };
}

export function buildPrinciples(root: string): SitePrinciple[] {
  const md = readFileSync(join(root, 'docs/harness-anatomy/ideal-harness.md'), 'utf8');
  const skillRates = rulePlacementSkillRates(root);
  const out: SitePrinciple[] = [];
  const re = /^### (\d+)\. (.+)\n\n([^\n]+)/gm;
  for (const m of md.matchAll(re)) {
    const title = m[2]!.trim();
    const first = m[3]!.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
    const sentence = need(/^(.+?[.:])(?:\s|$)/.exec(first), `principle ${m[1]}: opening sentence`)[1]!.replace(/:$/, '.');
    const anchor = `${m[1]}-` + title.toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/\s+/g, '-');
    const basePlain = need(PRINCIPLE_PLAIN[title], `principle "${title}" has no plain wording in site-guide.ts`);
    const plain_why = title === 'Enforce critical rules with hooks or startup triggers, and never silently truncate rules files'
      ? `On Hermes Agent (${skillRates.hermes}) and Claude Code, an installed skill with nothing telling the agent to use it went largely unused or made no clear difference, even though Codex (${skillRates.codex}) and OpenClaw (${skillRates.openclaw}) followed it in our rule-placement test.`
      : basePlain.plain_why;
    out.push({ n: Number(m[1]), plain: basePlain.plain, plain_why, title, why: plainify(sentence), anchor });
  }
  if (out.length < 5) throw new Error(`site-guide: expected the numbered principles in ideal-harness.md, found ${out.length}`);
  return out;
}
