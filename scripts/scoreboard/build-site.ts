#!/usr/bin/env bun
// Deterministically compiles committed scoreboard entries, benchmark receipts, published study reports,
// copy-paste recipes, and disclosures into the zero-backend static web scoreboard under docs/site/.
// Table rows and Pareto coordinates come directly from committed JSON receipts and paired-cost files.
//
// Usage:
//   bun scripts/scoreboard/build-site.ts                    (write docs/site/)
//   bun scripts/scoreboard/build-site.ts --check            (exit 1 when any file in docs/site/ differs)
//   bun scripts/scoreboard/build-site.ts --out <dir>        (write to a custom directory)
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { taskBootstrapMean } from '../../runner/stats/frontier.ts';
import {
  benchmarkFolders,
  buildAll,
  effortFor,
  getPath,
  pairedCostPath,
  rankRows,
  type RankedRow,
  type Row,
  type Table,
  type TaskCosts,
} from './build.ts';
import { validateReports, type ReportRow } from './schema.ts';
import {
  CODEX_SOL_FALLBACK,
  benchmarkPlain,
  buildDecisions,
  buildPrinciples,
  fmtPct,
  fmtPts,
  fmtTimes,
  plainCall,
  plainify,
  testedMonth,
  buildMemoryGuide,
  type BenchmarkPlain,
  type MemoryGuide,
  type SiteDecision,
  type SitePrinciple,
} from './site-guide.ts';
import { renderAppJs, renderIndexHtml, renderStylesCss } from './site-render.ts';

const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const PLAIN_PENDING: BenchmarkPlain = { name: '', question: '', answer: '', how: '', limits: [], settings: '', score_label: '', cost_label: '' };

export const SITE_DATA_SCHEMA = 'harness-evals/site-data@2';
export const REPO_BLOB_BASE = 'https://github.com/garrytan/g-harness-evals/blob/main/';

export type SiteCategory =
  | 'coding'
  | 'multi-user'
  | 'memory'
  | 'execution-memory'
  | 'code-review'
  | 'context-management'
  | 'method';

export interface CategoryMeta {
  id: Exclude<SiteCategory, 'method'>;
  label: string;
  short_label: string;
  description: string;
}

export const CATEGORIES: CategoryMeta[] = [
  {
    id: 'coding',
    label: 'Coding',
    short_label: 'Coding',
    description: 'Command-line engineering tasks and real GitHub issues with automated test verifiers.',
  },
  {
    id: 'multi-user',
    label: 'Multi-user Team Chat',
    short_label: 'Multi-user',
    description: 'Workspace assistants serving multiple teammates across channels, DMs, and access boundaries.',
  },
  {
    id: 'memory',
    label: 'Memory',
    short_label: 'Memory',
    description: 'Picking a codebase back up after days away, and remembering what was said in earlier conversations.',
  },
  {
    id: 'code-review',
    label: 'Code Review',
    short_label: 'Code Review',
    description: 'Catching test-proven bugs in real merged open-source pull requests.',
  },
  {
    id: 'context-management',
    label: 'Context Management',
    short_label: 'Context Mgmt',
    description: 'Holding coding accuracy while reducing spend under tight context budgets.',
  },
];

/** Staged category metadata promoted into CATEGORIES once the first counted execution-memory benchmark lands. */
export const EXECUTION_MEMORY_CATEGORY: CategoryMeta = {
  id: 'execution-memory',
  label: 'Execution Memory & Learning Transfer',
  short_label: 'Execution Memory',
  description: 'Learning from past failures, disproved fixes, skill revisions, and changed rules on unseen tasks without leaking across scopes.',
};

export interface SiteBenchmarkRow {
  id: string;
  harness: string;
  version: string;
  model: string;
  setup: string;
  effort: string;
  pass_rate: number;
  pass_ci95: [number, number] | null;
  passes: number;
  scored: number;
  usd_per_solved: number | null;
  usd_per_solved_ci95: [number, number] | null;
  cost_corrected: boolean;
  original_usd_per_solved: number | null;
  usd_per_trial: number;
  wall_median_s: number | null;
  rank: number | null;
  cheapest: boolean;
  vs_cheapest: { ratio: number | null; ci95: [number, number] | null; note?: string | null } | null;
  pass_guarded: boolean;
  call: string;
  call_plain: string;
  original_pass_rate?: number;
  vs_baseline?: RowComparison;
  secondary_metric?: { label: string; value: number; ci95: [number, number] | null; passes?: number; scored?: number };
  /** One or two sentences a reader needs next to this row's numbers, shown on its detail card. */
  reader_note?: string;
  caveats: string[];
}

/** A row's structured comparison with its own baseline row, read from the run's analysis file. */
export interface RowComparison {
  baseline_id: string;
  baseline_label: string;
  metric_label: string;
  delta: number;
  ci95: [number, number] | null;
  p_adjusted: number | null;
  cost_ratio: number | null;
  cost_ratio_ci95: [number, number] | null;
  cost_label: string;
  note: string | null;
  paired_rate?: number;
  paired_baseline_rate?: number;
}

export interface BenchmarkDesign {
  tasks: number | null;
  same_everywhere: number | null;
  detectable_gap_pts: [number, number] | null;
  tested: string;
}

export interface SiteBenchmark {
  id: string;
  title: string;
  short_title: string;
  category: Exclude<SiteCategory, 'method'>;
  split: string;
  public: boolean;
  effort_label: string;
  lead: string;
  report: string;
  x_label: string;
  y_label: string;
  has_ranks: boolean;
  caveats: string[];
  cant_run: { harness: string; model: string; reason: string }[];
  design: BenchmarkDesign;
  plain: BenchmarkPlain;
  rows: SiteBenchmarkRow[];
}

export interface SiteStudy {
  folder: string;
  date: string;
  title: string;
  question: string;
  category: SiteCategory;
  grade: 'frontier' | 'method' | 'appendix' | 'unindexed';
  status: string;
  verdict: 'KEEP' | 'FIX-METHOD' | 'CUT-CANDIDATE' | 'INCONCLUSIVE' | null;
  verdict_quote: string | null;
  summary: string;
  summary_plain: string;
  superseded_by: string | null;
  report: string;
  also: string[];
  reproduce: string | null;
  indexed: boolean;
}

export interface SiteRecipe {
  slug: string;
  title: string;
  category: Exclude<SiteCategory, 'method'>;
  results: { outcome: string; value: string; source: string }[];
  when_to_use: string;
  caveat: string;
  caveat_plain: string;
  snippet_label: string;
  snippet: string;
  alt_snippet_label?: string;
  alt_snippet?: string;
  recipe_path: string;
  report_path: string;
}

export interface SiteData {
  schema: typeof SITE_DATA_SCHEMA;
  repo_blob_base: string;
  categories: CategoryMeta[];
  benchmarks: SiteBenchmark[];
  studies: SiteStudy[];
  recipes: SiteRecipe[];
  decisions: SiteDecision[];
  memory_guide: MemoryGuide;
  principles: SitePrinciple[];
  disclosures: string[];
  stats: {
    benchmark_count: number;
    setup_count: number;
    distinct_setup_count: number;
    published_studies_count: number;
    frontier_studies_count: number;
    recipe_count: number;
  };
}

const r4 = (n: number): number => Math.round(n * 10000) / 10000;
const r2 = (n: number): number => Math.round(n * 100) / 100;
const stripInternalRuleCodes = (s: string): string => s.replace(/\s*\(R\d{2,}\)/g, '');
const cleanProse = (s: string): string =>
  stripInternalRuleCodes(s)
    .replace(/\s*\u2014\s*/g, ': ')
    .replace(/\s+/g, ' ')
    .trim();

const prettifyModel = (raw: string): string => {
  const map: Record<string, string> = {
    'anthropic:claude-opus-5-5': 'Claude Opus 5.5',
    'openai:gpt-6.2-sol': 'GPT-6.2 Sol',
    'particle:particle-1': 'particle-1',
    'google:gemini-4-neon': 'Gemini 4 Neon',
  };
  return map[raw] ?? raw;
};

const prettifyHarness = (raw: string): string => {
  const map: Record<string, string> = {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    openclaw: 'OpenClaw',
    hermes: 'Hermes Agent',
    qm: 'QM',
    pi: 'Pi',
    'gemini-cli': 'Gemini CLI',
  };
  return map[raw] ?? raw;
};

const BENCHMARK_TITLES: Record<string, { title: string; short_title: string }> = {
  'openclaw-2026-12-10-astra-refresh-2026-12': {
    title: 'Coding harness refresh: 52 Terminal-Bench 2.1 tasks (GPT-6.3 Astra, OpenClaw 2026.12.10 & QM)',
    short_title: 'TB 2.1 Astra Refresh',
  },
  'gpt-6.3-astra-scoreboard-2026-12': {
    title: 'Coding harness comparison: 52 Terminal-Bench 2.1 tasks (GPT-6.3 Astra)',
    short_title: 'TB 2.1 GPT-6.3 Astra',
  },
  'gemini-neon-scoreboard-2026-12': {
    title: 'Coding harness comparison: 52 Terminal-Bench 2.1 tasks (Gemini 4 Neon)',
    short_title: 'TB 2.1 Gemini 4 Neon',
  },
  'frontier-shootout-2026-11-tb': {
    title: 'Coding shootout: 52 Terminal-Bench 2.1 tasks across 11 models',
    short_title: 'TB 2.1 Shootout (11 models)',
  },
  'frontier-harness-2026-11': {
    title: 'Coding harness comparison: 52 Terminal-Bench 2.1 tasks (Opus 5.5 & GPT-6.1 Sol)',
    short_title: 'TB 2.1 Core Harnesses',
  },
  'frontier-shootout-2026-11-qm': {
    title: 'Coding with QM added: 52 Terminal-Bench 2.1 tasks (Opus 5.5)',
    short_title: 'TB 2.1 + QM (Opus 5.5)',
  },
  'frontier-shootout-2026-11-fresh': {
    title: 'Fresh GitHub issues: 107 July 2026 issues in Pi (5 frontier models)',
    short_title: '107 Fresh Issues (Pi)',
  },
  'matrix-mu-2026-11': {
    title: 'Multi-user team chat: 20 public v0.3 tasks (Opus 5.5 & GPT-6.1 Sol)',
    short_title: 'Multi-user v0.3 Matrix',
  },
  'waterfall-frontier-2026-11': {
    title: 'Multi-user cost breakdown: 20 public v0.3 tasks (Opus 5.5 & GPT-6.1 Sol)',
    short_title: 'Multi-user v0.3 Cost Breakdown',
  },
};

function stripInlineMd(s: string): string {
  return cleanProse(
    s
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1'),
  );
}

function readPairedCosts(root: string, t: Table): { cells: TaskCosts; bootOpts: { seed: number; draws: number } } | null {
  const e = t.entry;
  if (!e.paired_cost) return null;
  const pcPath = join(root, pairedCostPath(e.run_id));
  if (!existsSync(pcPath)) {
    throw new Error(`${e.run_id}: missing paired-cost file ${pcPath}`);
  }
  const raw = JSON.parse(readFileSync(pcPath, 'utf8')) as { cells?: TaskCosts };
  if (!raw.cells) {
    throw new Error(`${e.run_id}: paired-cost file ${pcPath} has no cells`);
  }
  const reportDir = dirname(e.report);
  const readNum = (src: { file: string; path: string }, label: string): number => {
    const abs = join(root, reportDir, src.file);
    if (!existsSync(abs)) {
      throw new Error(`${e.run_id}: missing ${label} file ${abs}`);
    }
    const val = getPath(JSON.parse(readFileSync(abs, 'utf8')), src.path);
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new Error(`${e.run_id}: ${label} at ${src.file}#${src.path} is not a finite number`);
    }
    return val;
  };
  return {
    cells: raw.cells,
    bootOpts: {
      seed: readNum(e.paired_cost.seed, 'paired_cost.seed'),
      draws: readNum(e.paired_cost.draws, 'paired_cost.draws'),
    },
  };
}

function convertScoreboardTable(root: string, t: Table): SiteBenchmark {
  const e = t.entry;
  const category: Exclude<SiteCategory, 'method'> = e.use_case === 'codegen' ? 'coding' : 'multi-user';
  const titles = BENCHMARK_TITLES[e.run_id] ?? { title: e.task_set.label, short_title: e.run_id };

  const rankedById = new Map<string, RankedRow>();
  if (e.role === 'main') {
    const models = [...new Set(t.rows.map((r) => r.model))];
    for (const model of models) {
      const mRows = t.rows.filter((r) => r.model === model);
      if (mRows.length > 1) {
        const ranked = rankRows(
          mRows,
          t.pairs,
          (r: Row) => t.basis[r.id] ?? null,
          t.pass_pairs,
          (r: Row) => t.basis_pass_rate[r.id] ?? r.pass_rate,
        );
        for (const rr of ranked) rankedById.set(rr.row.id, rr);
      }
    }
  }

  const paired = readPairedCosts(root, t);

  const rows: SiteBenchmarkRow[] = t.rows.map((r) => {
    const rr = rankedById.get(r.id);
    const bc = t.basis_cost[r.id];
    const basisTasks = paired?.cells[r.id] ? Object.values(paired.cells[r.id]!) : null;
    const basisScored = basisTasks ? basisTasks.reduce((s, x) => s + x.scored, 0) : r.scored;
    const basisRecorded = basisTasks
      ? basisTasks.reduce((s, x) => s + (x.outcomes ? x.outcomes.length : x.scored), 0)
      : r.scored;
    const basisPassRate = t.basis_pass_rate[r.id] ?? r.pass_rate;
    const basisUsd = bc ? bc.usd_per_solve : null;
    const basisUsdPerTrial = bc && basisRecorded > 0 ? bc.usd / basisRecorded : r.usd_per_trial;

    const hasRegrade = Boolean(e.paired_cost?.correction?.regrade);
    const hasCostCorrection = Boolean(e.paired_cost?.correction);
    const passesChanged = Boolean(
      hasRegrade && bc && (bc.solves !== r.passes || basisScored !== r.scored || Math.abs(basisPassRate - r.pass_rate) > 1e-4),
    );
    const costChanged = Boolean(
      hasCostCorrection &&
        bc &&
        ((basisUsd === null) !== (r.usd_per_solved === null) ||
          (basisUsd !== null && r.usd_per_solved !== null && r2(basisUsd) !== r2(r.usd_per_solved)) ||
          Math.abs(basisUsdPerTrial - r.usd_per_trial) > 5e-4),
    );
    const isCorrected = passesChanged || costChanged;

    const effectivePasses = passesChanged && bc ? bc.solves : r.passes;
    const effectiveScored = passesChanged && basisTasks ? basisScored : r.scored;
    const effectivePassRate = passesChanged ? basisPassRate : r.pass_rate;
    let effectivePassCi: [number, number] = [r6(r.pass_ci95[0]), r6(r.pass_ci95[1])];
    if (passesChanged && basisTasks && paired) {
      const shares = basisTasks.filter((x) => x.scored > 0).map((x) => x.solves / x.scored);
      const boot = taskBootstrapMean(shares, paired.bootOpts);
      if (boot?.ci95) effectivePassCi = [r6(boot.ci95[0]), r6(boot.ci95[1])];
    }

    const effectiveUsd = isCorrected && bc ? basisUsd : r.usd_per_solved;
    const effectiveCi = isCorrected
      ? (bc?.ci95 ? ([r4(bc.ci95[0]), r4(bc.ci95[1])] as [number, number]) : null)
      : r.usd_per_solved_ci95
        ? ([r4(r.usd_per_solved_ci95[0]), r4(r.usd_per_solved_ci95[1])] as [number, number])
        : null;
    const effectiveUsdPerTrial = isCorrected && bc ? basisUsdPerTrial : r.usd_per_trial;
    const ef = effortFor(e, r.model);

    const rowCaveats = r.caveats.map(cleanProse);
    if (passesChanged) {
      rowCaveats.unshift(
        `‡ Pass rate, passes (${effectivePasses}/${effectiveScored}), cost/trial, and cost/solve are unified on the post-correction trial basis (originally published as ${(r.pass_rate * 100).toFixed(1)}%, ${r.passes}/${r.scored}).`,
      );
    }

    return {
      id: r.id,
      harness: r.harness,
      version: r.version,
      model: r.model,
      setup: 'Plain install',
      effort: ef.label,
      pass_rate: r6(effectivePassRate),
      pass_ci95: effectivePassCi,
      passes: effectivePasses,
      scored: effectiveScored,
      usd_per_solved: effectiveUsd === null ? null : r4(effectiveUsd),
      usd_per_solved_ci95: effectiveCi,
      cost_corrected: isCorrected || r.first_published !== undefined,
      original_usd_per_solved: r.first_published ? r4(r.first_published.usd_per_solved) : isCorrected && r.usd_per_solved !== null ? r4(r.usd_per_solved) : null,
      usd_per_trial: r4(effectiveUsdPerTrial),
      wall_median_s: Number(r.wall_median_s.toFixed(1)),
      rank: rr?.rank ?? null,
      cheapest: rr?.cheapest ?? false,
      vs_cheapest: rr?.vs_cheapest
        ? {
            ratio: rr.vs_cheapest.ratio === null ? null : r4(rr.vs_cheapest.ratio),
            ci95: rr.vs_cheapest.ci95 ? [r4(rr.vs_cheapest.ci95[0]), r4(rr.vs_cheapest.ci95[1])] : null,
            note: rr.vs_cheapest.note ?? null,
          }
        : null,
      pass_guarded: rr?.pass_guarded ?? false,
      call: cleanProse(r.call),
      call_plain: '',
      ...(r.first_published ? { original_pass_rate: r6(r.first_published.pass_rate) } : passesChanged ? { original_pass_rate: r6(r.pass_rate) } : {}),
      caveats: rowCaveats,
    };
  });

  return {
    id: e.run_id,
    title: titles.title,
    short_title: titles.short_title,
    category,
    split: e.task_set.split,
    public: e.task_set.public,
    effort_label: e.effort.label,
    lead: stripInlineMd(t.lead),
    report: e.report,
    x_label: 'Cost per solved task (USD)',
    y_label: 'Pass rate (%)',
    has_ranks: rankedById.size > 0,
    caveats: e.caveats.map(cleanProse),
    cant_run: (e.cant_run ?? []).map((c) => ({
      harness: c.harness,
      model: c.model,
      reason: cleanProse(c.reason),
    })),
    design: {
      tasks: t.n_tasks,
      same_everywhere: t.same_everywhere,
      detectable_gap_pts: t.mdd ? [t.mdd[0] * 100, t.mdd[1] * 100] : null,
      tested: testedMonth(e.run_id),
    },
    plain: PLAIN_PENDING,
    rows,
  };
}

/**
 * Why gbrain's Codex row can't be read as a verdict on gbrain: runner/trial/return-task.ts and
 * tasks/repo/return-v1/_shared/preamble.return*.md (the notes prompt adds the instruction, the gbrain prompt doesn't).
 */
const RETURN_CODEX_GBRAIN_NOTE =
  "Our prompt told the notes setup on every turn to write down decisions, failed approaches and promises. It didn't tell the gbrain setup to, and gbrain only imported the earlier chats. The same was true in Claude Code, where the two tied, and every Codex setup here ran on fallback settings for its model, so this test can't say why gbrain lost in Codex.";

interface WeekArm {
  trials: number;
  counted: number;
  memory_score: number;
  memory_score_ci: [number, number];
  checks: { memory?: number };
  memory_checks: number;
  all_required_passed: number;
  usd_total: number;
}
interface WeekPair { mean_difference: number; ci: [number, number] }

function buildAlwaysOnWeekBenchmark(root: string): SiteBenchmark {
  const runDir = 'docs/benchmarks/2026-11-22-always-on-week';
  const qmDir = 'docs/benchmarks/2026-12-05-always-on-week-qm';
  const read = <T>(path: string): T => JSON.parse(readFileSync(join(root, path), 'utf8')) as T;
  const first = read<{ arms: Record<string, WeekArm>; paired: Record<string, WeekPair & { per_task: Record<string, number> }> }>(
    `${runDir}/results/analysis/analysis.json`,
  );
  const later = read<{ arms: Record<string, WeekArm> }>(`${qmDir}/results/analysis/analysis.json`);
  const laterPaired = read<{ paired_vs_594: Record<string, WeekPair> }>(`${qmDir}/results/analysis/compare.json`).paired_vs_594;
  const qmNote = 'By default QM keeps what it heard in a channel out of direct messages, and every memory question in this test was asked in a direct message.';

  const setups: {
    id: string;
    arm: WeekArm | undefined;
    harness: string;
    version: string;
    setup: string;
    base?: { id: string; label: string; pair: WeekPair | undefined };
    note?: string;
    caveats: string[];
  }[] = [
    {
      id: 'cc-opus-gbrain-week',
      arm: first.arms['cc-opus-gbrain-week'],
      harness: 'Claude Code',
      version: 'gbrain v0.60.763.0',
      setup: 'gbrain v0.60.763.0 (saves every message)',
      base: { id: 'cc-opus-files-week', label: 'plain notes', pair: first.paired['cc-opus-gbrain-week - cc-opus-files-week'] },
      note: 'gbrain saved every message by itself and the agent was told to search it first. The plain notes setup had to choose what to write down.',
      caveats: ['gbrain ran with live ingestion on: every chat message was saved as it arrived.'],
    },
    {
      id: 'cc-opus-files-week',
      arm: first.arms['cc-opus-files-week'],
      harness: 'Claude Code',
      version: 'pinned (Nov 2026)',
      setup: 'Plain notes (memory/ folder)',
      base: { id: 'cc-opus-bare-week', label: 'no memory', pair: first.paired['cc-opus-files-week - cc-opus-bare-week'] },
      caveats: ['The agent was told to keep and read a memory/ folder of Markdown files.'],
    },
    {
      id: 'qm-opus-native-week-2026-12',
      arm: later.arms['qm-opus-native-week'],
      harness: 'QM',
      version: 'main@bb78521e',
      setup: 'QM memory, December',
      base: { id: 'cc-opus-bare-week', label: 'no memory', pair: laterPaired['qm-opus-native-week (main@bb78521e) - cc-opus-bare-week (#594)'] },
      note: qmNote,
      caveats: [`Ran in December on the same tasks: ${qmDir}/report.md.`],
    },
    {
      id: 'qm-opus-native-week',
      arm: first.arms['qm-opus-native-week'],
      harness: 'QM',
      version: 'main@77024e79',
      setup: 'QM memory, November',
      base: { id: 'cc-opus-bare-week', label: 'no memory', pair: first.paired['qm-opus-native-week - cc-opus-bare-week'] },
      note: qmNote,
      caveats: ['One of the 40 tries ended in a harness error and still counts.'],
    },
    {
      id: 'cc-opus-bare-week',
      arm: first.arms['cc-opus-bare-week'],
      harness: 'Claude Code',
      version: 'pinned (Nov 2026)',
      setup: 'No memory',
      caveats: [],
    },
  ];

  const rows: SiteBenchmarkRow[] = setups.map((s) => {
    if (!s.arm) throw new Error(`always-on-week missing setup ${s.id}`);
    if (s.arm.counted !== s.arm.trials) throw new Error(`always-on-week ${s.id}: ${s.arm.trials - s.arm.counted} tries left out`);
    if (s.base && !s.base.pair) throw new Error(`always-on-week missing comparison for ${s.id}`);
    const passes = s.arm.checks.memory ?? 0;
    const call = s.base
      ? `memory score ${(s.arm.memory_score * 100).toFixed(1)}%; ${s.base.pair!.mean_difference >= 0 ? '+' : ''}${(s.base.pair!.mean_difference * 100).toFixed(1)} pts vs ${s.base.label} [${(s.base.pair!.ci[0] * 100).toFixed(1)}, ${(s.base.pair!.ci[1] * 100).toFixed(1)}]`
      : `no memory baseline (${passes} of ${s.arm.memory_checks} memory checks)`;
    return {
      id: s.id,
      harness: s.harness,
      version: s.version,
      model: 'Claude Opus 5.5',
      setup: s.setup,
      effort: 'shipped defaults',
      pass_rate: r6(s.arm.memory_score),
      pass_ci95: [r6(s.arm.memory_score_ci[0]), r6(s.arm.memory_score_ci[1])],
      passes,
      scored: s.arm.memory_checks,
      usd_per_solved: null,
      usd_per_solved_ci95: null,
      cost_corrected: false,
      original_usd_per_solved: null,
      usd_per_trial: r4(s.arm.usd_total / s.arm.trials),
      wall_median_s: null,
      rank: null,
      cheapest: false,
      vs_cheapest: null,
      pass_guarded: false,
      call,
      call_plain: '',
      ...(s.base
        ? {
            vs_baseline: {
              baseline_id: s.base.id,
              baseline_label: s.base.label,
              metric_label: 'memory checks passed',
              delta: r6(s.base.pair!.mean_difference),
              ci95: [r6(s.base.pair!.ci[0]), r6(s.base.pair!.ci[1])] as [number, number],
              p_adjusted: null,
              cost_ratio: null,
              cost_ratio_ci95: null,
              cost_label: 'cost per simulated week',
              note: null,
            },
          }
        : {}),
      secondary_metric: {
        label: 'Every required check passed',
        value: r6(s.arm.all_required_passed / s.arm.counted),
        ci95: null,
        passes: s.arm.all_required_passed,
        scored: s.arm.counted,
      },
      ...(s.note ? { reader_note: s.note } : {}),
      caveats: s.caveats,
    };
  });

  return {
    id: 'always-on-week-2026-11',
    title: 'A simulated week of team chat: memory across conversations, 10 public tasks',
    short_title: 'Always-on week (10 public)',
    category: 'memory',
    split: 'dev',
    public: true,
    effort_label: 'shipped defaults',
    lead: "Chart plots the share of memory checks passed vs list-price cost per simulated week. A memory check asks for a fact in a different conversation from the one that heard it, after a restart, and passes only if the fact was no longer readable anywhere else.",
    report: `${runDir}/report.md`,
    x_label: 'Cost per simulated week (USD)',
    y_label: 'Memory checks passed (%)',
    has_ranks: false,
    caveats: [
      'Claude Opus 5.5 only. The memory comparison ran in Claude Code only.',
      'gbrain saved every message by itself and the agent was told to search it first. The plain notes setup was told to keep a folder of files and had to choose what to write.',
      qmNote,
      `QM ran twice: main@77024e79 in November with the other setups, and main@bb78521e in December (${qmDir}/report.md).`,
      'The week was simulated: several days of chat on a simulated clock, not real elapsed days.',
      'The report said in advance that this test could detect differences of about 35 points.',
    ],
    cant_run: [],
    design: {
      tasks: Object.keys(first.paired['cc-opus-gbrain-week - cc-opus-files-week']!.per_task).length,
      same_everywhere: null,
      detectable_gap_pts: null,
      tested: testedMonth('always-on-week-2026-11'),
    },
    plain: PLAIN_PENDING,
    rows,
  };
}

function buildReturnToProjectBenchmark(root: string): SiteBenchmark {
  const report = 'docs/benchmarks/2026-12-return-to-project/report.md';
  const exp = JSON.parse(
    readFileSync(join(root, 'docs/benchmarks/2026-12-return-to-project/sealed-results/export.json'), 'utf8'),
  ) as {
    cells: Record<
      string,
      { n: number; passes: number; pass_rate: number; ci95: [number, number]; excluded: number; usd_total: number }
    >;
  };
  const agg = JSON.parse(
    readFileSync(join(root, 'docs/benchmarks/2026-12-return-to-project/custodian-aggregates.json'), 'utf8'),
  ) as {
    code_analysis: {
      arms: Record<
        string,
        {
          harness: string;
          memory_mode: string;
          return_score: number;
          return_score_ci: [number, number];
        }
      >;
      primary: Record<string, { mean_difference: number; ci: [number, number]; test: { tasks: number; p_holm?: number } }>;
      secondary: Record<string, { mean_difference: number; ci: [number, number]; test: { tasks: number } }>;
    };
  };
  const contrasts = { ...agg.code_analysis.secondary, ...agg.code_analysis.primary };
  const baselineOf: Record<string, { id: string; label: string }> = {
    'codex-sol-files': { id: 'codex-sol-none', label: 'no memory' },
    'cc-opus-files': { id: 'cc-opus-none', label: 'no memory' },
    'cc-opus-gstack': { id: 'cc-opus-files', label: 'plain notes' },
    'cc-opus-gbrain': { id: 'cc-opus-files', label: 'plain notes' },
    'codex-sol-gbrain': { id: 'codex-sol-files', label: 'plain notes' },
  };
  const returnTasks = Object.values(agg.code_analysis.primary)[0]?.test.tasks ?? null;

  const setupLabels: Record<string, string> = {
    none: 'No memory',
    notes: 'Plain notes (CLAUDE.md / AGENTS.md + notes/)',
    gbrain: 'gbrain v0.60.791.0 (session import)',
    'gstack-triggered': 'gstack triggered (/context-save + /context-restore)',
    'gstack-installed': 'gstack installed (no trigger)',
  };

  const order = [
    'codex-sol-files',
    'cc-opus-files',
    'cc-opus-gstack',
    'cc-opus-gbrain',
    'cc-opus-gstack-plain',
    'codex-sol-gbrain',
    'cc-opus-none',
    'codex-sol-none',
  ];

  const rows: SiteBenchmarkRow[] = order.map((id) => {
    const c = exp.cells[id];
    const a = agg.code_analysis.arms[id];
    if (!c || !a) throw new Error(`return-to-project missing cell ${id}`);
    const model = id.startsWith('cc-opus') ? 'Claude Opus 5.5' : 'GPT-6.2 Sol';
    const recorded = c.n + (c.excluded ?? 0);
    const usdPerTrial = recorded > 0 ? r4(c.usd_total / recorded) : 0;
    const usdPerSolved = c.passes > 0 ? r4(c.usd_total / c.passes) : null;
    const callById: Record<string, string> = {
      'codex-sol-files': '+43.5 pts return score vs no memory; beats gbrain by +26.9 pts',
      'cc-opus-files': '+41.2 pts return score vs no memory (alongside built-in auto-memory)',
      'cc-opus-gbrain': 'not distinguished from plain notes (+0.9 pts [-7.4, +10.2], Holm p = 0.822)',
      'cc-opus-gstack': 'not distinguished from plain notes (+0.9 pts [-6.9, +8.8]) at 2.27x per-trial cost',
      'cc-opus-gstack-plain': 'descriptive (1 rep/task); opened /context-restore 0/24 times',
      'codex-sol-gbrain': 'trailed plain notes by -26.9 pts [-38.0, -16.7] (Holm p = 0.000038)',
      'cc-opus-none': 'no memory baseline (4.2% full pass)',
      'codex-sol-none': 'no memory baseline (0 full passes; cost/solve undefined)',
    };
    return {
      id,
      harness: prettifyHarness(a.harness),
      version: 'pinned (Dec 2026)',
      model,
      setup: setupLabels[a.memory_mode] ?? a.memory_mode,
      effort: 'shipped defaults',
      pass_rate: r6(c.pass_rate),
      pass_ci95: [r6(c.ci95[0]), r6(c.ci95[1])],
      passes: c.passes,
      scored: c.n,
      usd_per_solved: usdPerSolved,
      usd_per_solved_ci95: null,
      cost_corrected: false,
      original_usd_per_solved: null,
      usd_per_trial: usdPerTrial,
      wall_median_s: null,
      rank: null,
      cheapest: false,
      vs_cheapest: null,
      pass_guarded: false,
      call: callById[id] ?? a.memory_mode,
      call_plain: '',
      ...(() => {
        const base = baselineOf[id];
        if (!base) return {};
        const c2 = contrasts[`${id} - ${base.id}`];
        if (!c2) throw new Error(`return-to-project missing contrast ${id} - ${base.id}`);
        const comparison: RowComparison = {
          baseline_id: base.id,
          baseline_label: base.label,
          metric_label: 'return score',
          delta: r6(c2.mean_difference),
          ci95: [r6(c2.ci[0]), r6(c2.ci[1])],
          p_adjusted: 'p_holm' in c2.test && typeof c2.test.p_holm === 'number' ? c2.test.p_holm : null,
          cost_ratio: null,
          cost_ratio_ci95: null,
          cost_label: 'cost per full pass',
          note: null,
        };
        return { vs_baseline: comparison };
      })(),
      secondary_metric: {
        label: 'Return score (3-check mean)',
        value: r6(a.return_score),
        ci95: [r6(a.return_score_ci[0]), r6(a.return_score_ci[1])],
      },
      ...(id === 'codex-sol-gbrain' ? { reader_note: RETURN_CODEX_GBRAIN_NOTE } : {}),
      caveats:
        id === 'cc-opus-files'
          ? ['Claude Code built-in auto-memory also persisted across sessions.']
          : id === 'cc-opus-gstack-plain'
            ? ['Descriptive 1 repetition per task (n = 24); skill opened 0/24 times.']
            : id.startsWith('codex-sol')
              ? [CODEX_SOL_FALLBACK]
              : [],
    };
  });

  return {
    id: 'return-to-project-2026-12',
    title: 'Returning to a project after days away: 24 sealed Python tasks',
    short_title: 'Return-to-Project Memory (24 sealed)',
    category: 'memory',
    split: 'heldout',
    public: false,
    effort_label: 'shipped defaults',
    lead: 'Plain instructed project notes beat no memory by over 40 return-score points on both Claude Code and Codex, matched gbrain and triggered gstack in Claude Code at lower cost, and beat gbrain by 26.9 points in Codex. Chart plots strict full-pass rate vs cost per full pass; hover for 3-check return score.',
    report,
    x_label: 'Cost per full pass (USD)',
    y_label: 'Full-pass rate (%)',
    has_ranks: false,
    caveats: [
      CODEX_SOL_FALLBACK,
      'Full pass requires fixing the bug AND passing every memory check on the same trial; hover or select any point for the headline 3-check return score.',
      'In Claude Code, built-in auto-memory also persisted across sessions on every memory setup.',
      'Sessions were spaced on the runner\'s simulation clock (labelled day 1, day 3 and day 8), never real elapsed days.',
      'Codex with no memory achieved 0 full passes (cost per full pass undefined; listed in the table below).',
    ],
    cant_run: [],
    design: { tasks: returnTasks, same_everywhere: null, detectable_gap_pts: null, tested: testedMonth('return-to-project-2026-12') },
    plain: PLAIN_PENDING,
    rows,
  };
}

function buildContextFoldingBenchmark(root: string): SiteBenchmark {
  const report = 'docs/benchmarks/2026-11-30-context-folding/report.md';
  const ana = JSON.parse(
    readFileSync(join(root, 'docs/benchmarks/2026-11-30-context-folding/results/analysis/analysis.json'), 'utf8'),
  ) as {
    cells: {
      cell: string;
      model: string;
      arm: string;
      trials: number;
      scored: number;
      passes: number;
      usd: number;
      usd_reserved: number;
      breaches: number;
      harness_errors: number;
    }[];
    fold_vs_plain: {
      by_model: Record<
        string,
        {
          pass: { delta: number; ci95: [number, number]; plain_rate: number; arm_rate: number };
          spend: { ratio: number; ci95: [number, number] };
          cost_per_solve: { ratio: number; ci95: [number, number] };
        }
      >;
      pooled: { pass: { tasks: number } };
    };
    api_vs_plain: Record<
      string,
      {
        pass: { delta: number; ci95: [number, number]; plain_rate: number; arm_rate: number } | null;
        spend: { ratio: number; ci95: [number, number] } | null;
        cost_per_solve: { ratio: number; ci95: [number, number] } | null;
      }
    >;
  };

  const setupNames: Record<string, string> = {
    plain: 'Plain OpenClaw compaction',
    fold: 'Deterministic folding + unfold(id)',
    api: 'Model-called context_compact (85% cue)',
  };

  const rows: SiteBenchmarkRow[] = ana.cells.map((c) => {
    // d1-analyze.ts already writes c.usd as usage.usd minus usd_reserved; do not subtract twice.
    const netUsd = c.usd;
    const passRate = c.scored > 0 ? r6(c.passes / c.scored) : 0;
    const usdPerTrial = c.trials > 0 ? r4(netUsd / c.trials) : 0;
    const usdPerSolved = c.passes > 0 ? r4(netUsd / c.passes) : null;
    const modelName = prettifyModel(c.model);
    let call = 'baseline (OpenClaw 2026.11.12 built-in compaction at 64K cap)';
    let comparison: RowComparison | null = null;
    const vsPlain = c.arm === 'fold' ? ana.fold_vs_plain.by_model[c.model] : c.arm === 'api' ? ana.api_vs_plain[c.model] : null;
    const plainCell = ana.cells.find((x) => x.model === c.model && x.arm === 'plain');
    if (vsPlain?.pass && vsPlain.cost_per_solve && plainCell) {
      comparison = {
        baseline_id: plainCell.cell,
        baseline_label: 'built-in compaction',
        metric_label: 'pass rate',
        delta: r6(vsPlain.pass.delta),
        ci95: [r6(vsPlain.pass.ci95[0]), r6(vsPlain.pass.ci95[1])],
        p_adjusted: null,
        cost_ratio: r4(vsPlain.cost_per_solve.ratio),
        cost_ratio_ci95: [r4(vsPlain.cost_per_solve.ci95[0]), r4(vsPlain.cost_per_solve.ci95[1])],
        cost_label: 'cost per solved issue',
        note: null,
        paired_rate: r6(vsPlain.pass.arm_rate),
        paired_baseline_rate: r6(vsPlain.pass.plain_rate),
      };
    }
    if (c.arm === 'fold') {
      const m = ana.fold_vs_plain.by_model[c.model];
      if (m) {
        const d = (m.pass.delta * 100).toFixed(1);
        call = `vs plain: ${Number(d) >= 0 ? '+' : ''}${d} pts pass, ${m.spend.ratio.toFixed(2)}x spend/trial, ${m.cost_per_solve.ratio.toFixed(2)}x cost/solve`;
      }
    } else if (c.arm === 'api') {
      const a = ana.api_vs_plain[c.model];
      if (a?.pass && a.cost_per_solve) {
        const fmtSigned = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`;
        call = `vs plain (top-up): ${fmtSigned(a.pass.delta)} pts pass [${fmtSigned(a.pass.ci95[0])}, ${fmtSigned(a.pass.ci95[1])}], ${a.cost_per_solve.ratio.toFixed(2)}x cost/solve`;
      }
    }
    return {
      id: c.cell,
      harness: 'OpenClaw',
      version: '2026.11.12',
      model: modelName,
      setup: setupNames[c.arm] ?? c.arm,
      effort: '64K input cap',
      pass_rate: passRate,
      pass_ci95: null,
      passes: c.passes,
      scored: c.scored,
      usd_per_solved: usdPerSolved,
      usd_per_solved_ci95: null,
      cost_corrected: false,
      original_usd_per_solved: null,
      usd_per_trial: usdPerTrial,
      wall_median_s: null,
      rank: null,
      cheapest: false,
      vs_cheapest: null,
      pass_guarded: false,
      call,
      call_plain: '',
      ...(comparison ? { vs_baseline: comparison } : {}),
      caveats: [
        ...(c.breaches > 0 ? [`${c.breaches} trials failed for at least one over-budget (>64K) request.`] : []),
        ...(c.harness_errors > 0 ? [`${c.harness_errors} harness errors counted as fails.`] : []),
        ...(c.arm === 'api'
          ? ['Requires an upstream host turn-rebuild call before shipping in production.']
          : []),
      ],
    };
  });

  return {
    id: 'context-folding-2026-12',
    title: 'Context folding under a 64K token cap: 76 real SWE-rebench GitHub issues',
    short_title: 'Context Folding (64K cap, 76 issues)',
    category: 'context-management',
    split: 'public',
    public: true,
    effort_label: '64K input cap (OpenClaw 2026.11.12)',
    lead: 'Deterministic folding of finished tool outputs with unfold(id) held pass rates flat (+0.7 pts [-3.0, +4.5]) while cutting spend per trial by 27% (0.73x) and cost per solve by 28% (0.72x). On GPT-6.2 Sol, model-called context_compact gained +7.9 pts at 0.48x cost per solve.',
    report,
    x_label: 'Cost per solved issue (USD)',
    y_label: 'Pass rate (%)',
    has_ranks: false,
    caveats: [
      'Every number describes a deliberately squeezed 64,000-token input cap, not full context windows.',
      'Includes a disclosed 16-trial top-up for shard spending stops; worst-case bounds without the top-up reach the same ship decisions.',
      'context_compact was tested on GPT-6.2 Sol only (OpenClaw 2026.11.12 did not expose token budgets on Opus).',
    ],
    cant_run: [
      {
        harness: 'OpenClaw (context_compact)',
        model: 'Claude Opus 5.5',
        reason: 'OpenClaw 2026.11.12 did not expose current turn or token budget on the Opus path.',
      },
    ],
    design: { tasks: ana.fold_vs_plain.pooled.pass.tasks, same_everywhere: null, detectable_gap_pts: null, tested: testedMonth('context-folding-2026-12') },
    plain: PLAIN_PENDING,
    rows,
  };
}

function buildReviewProvenBugsBenchmark(root: string): SiteBenchmark {
  const report = 'docs/benchmarks/2026-12-review-proven-bugs/report.md';
  const ana = JSON.parse(
    readFileSync(join(root, 'docs/benchmarks/2026-12-review-proven-bugs/results/analysis/analysis.json'), 'utf8'),
  ) as {
    scope: { bug_units: number; clean_units: number; reclassified: string[] };
    cells: {
      cell: string;
      harness: string;
      model: string;
      arms: {
        arm: string;
        usd_per_session: number;
        usd_per_caught_bug: number | null;
        median_wall_seconds: number;
      }[];
      verdict: { label: string; rule: string };
      told?: { any: { rate: { variant: number; reference: number }; delta: number; ci95: [number, number]; p_holm: number | null } };
      installed?: { any: { rate: { variant: number; reference: number }; delta: number; ci95: [number, number] } };
      versus?: { any: { rate: { variant: number; reference: number }; delta: number; ci95: [number, number] } };
    }[];
  };

  const setupNames: Record<string, string> = {
    plain: 'Plain review (no gstack)',
    installed: 'gstack installed (not named)',
    told: 'Explicitly told (/review or $review)',
  };

  const rows: SiteBenchmarkRow[] = [];
  for (const c of ana.cells) {
    const verdictLabel = c.verdict.label;
    const verdictRule = cleanProse(c.verdict.rule);
    const shortReason = verdictRule.includes('catch did not pass')
      ? 'catch-rate gain did not pass'
      : verdictRule.includes('clean PRs left')
        ? `clean-PR guardrail unreadable (${(/(\d+) clean PRs left, fewer than the (\d+)/.exec(verdictRule) ?? ['', '?', '?']).slice(1, 3).join(' vs ')} needed)`
        : verdictRule.includes('never activated')
          ? 'did not activate unasked'
          : verdictRule;

    const plainReason = verdictRule.includes('catch did not pass')
      ? 'the gain did not pass the planned test'
      : verdictRule.includes('clean PRs left')
        ? 'too few clean pull requests were left to judge false alarms'
        : verdictRule.includes('never activated')
          ? 'the skill never ran without being asked'
          : null;
    const verdictNote = plainReason ? `Study verdict for this setup: ${verdictLabel.toLowerCase()}, ${plainReason}` : null;
    const versusNote = verdictRule.includes('never activated')
      ? `${prettifyHarness(c.harness)} ran the plain review only. It has no gstack result because its gstack edition never started without being asked`
      : verdictNote;
    const referenceCell = ana.cells.find((x) => x.harness === 'claude-code' && x.model === c.model && x.cell !== c.cell);
    const plainArm = c.arms.find((x) => x.arm === 'plain');

    for (const a of c.arms) {
      let rate: number | null = null;
      let call = 'plain baseline';
      let comparison: RowComparison | null = null;
      const contrast = a.arm === 'told' ? c.told?.any : a.arm === 'installed' ? c.installed?.any : a.arm === 'plain' ? c.versus?.any : null;
      if (contrast) {
        const versus = a.arm === 'plain';
        if (versus && !referenceCell) throw new Error('review-proven-bugs: no primary Claude Code cell for the QM contrast');
        const costRatio = !versus && plainArm?.usd_per_caught_bug && a.usd_per_caught_bug ? r4(a.usd_per_caught_bug / plainArm.usd_per_caught_bug) : null;
        comparison = {
          baseline_id: versus ? `${referenceCell!.cell.toLowerCase()}-plain` : `${c.cell.toLowerCase()}-plain`,
          baseline_label: versus ? 'a plain review in Claude Code' : 'a plain review',
          metric_label: 'bug-catch rate',
          delta: r6(contrast.delta),
          ci95: [r6(contrast.ci95[0]), r6(contrast.ci95[1])],
          p_adjusted: 'p_holm' in contrast && typeof contrast.p_holm === 'number' ? contrast.p_holm : null,
          cost_ratio: costRatio,
          cost_ratio_ci95: null,
          cost_label: 'cost per caught bug',
          note: a.arm === 'installed' ? null : versus ? versusNote : verdictNote,
        };
      }
      if (a.arm === 'plain') {
        rate = c.told?.any.rate.reference ?? c.versus?.any.rate.variant ?? null;
        if (c.versus) {
          const d = (c.versus.any.delta * 100).toFixed(1);
          call = `vs Claude Code plain (Opus 5.5): ${d} pts [${(c.versus.any.ci95[0] * 100).toFixed(1)}, ${(c.versus.any.ci95[1] * 100).toFixed(1)}] (${verdictLabel}: ${shortReason})`;
        }
      } else if (a.arm === 'told' && c.told) {
        rate = c.told.any.rate.variant;
        const d = (c.told.any.delta * 100).toFixed(1);
        const hp = c.told.any.p_holm !== null ? `, Holm p = ${c.told.any.p_holm.toFixed(4)}` : '';
        call = `vs plain: ${Number(d) >= 0 ? '+' : ''}${d} pts [${(c.told.any.ci95[0] * 100).toFixed(1)}, ${(c.told.any.ci95[1] * 100).toFixed(1)}]${hp} (${verdictLabel}: ${shortReason})`;
      } else if (a.arm === 'installed' && c.installed) {
        rate = c.installed.any.rate.variant;
        const d = (c.installed.any.delta * 100).toFixed(1);
        call = `vs plain: ${Number(d) >= 0 ? '+' : ''}${d} pts [${(c.installed.any.ci95[0] * 100).toFixed(1)}, ${(c.installed.any.ci95[1] * 100).toFixed(1)}]`;
      }
      if (rate === null) continue;
      rows.push({
        id: `${c.cell.toLowerCase()}-${a.arm}`,
        harness: prettifyHarness(c.harness),
        version: a.arm === 'plain' ? 'no gstack in the review container' : 'gstack v1.105.4.0',
        model: prettifyModel(c.model),
        setup: setupNames[a.arm] ?? a.arm,
        effort: 'shipped defaults',
        pass_rate: r6(rate),
        pass_ci95: null,
        passes: Math.round(rate * ana.scope.bug_units),
        scored: ana.scope.bug_units,
        usd_per_solved: a.usd_per_caught_bug === null ? null : r4(a.usd_per_caught_bug),
        usd_per_solved_ci95: null,
        cost_corrected: false,
        original_usd_per_solved: null,
        usd_per_trial: r4(a.usd_per_session),
        wall_median_s: Number(a.median_wall_seconds.toFixed(1)),
        rank: null,
        cheapest: false,
        vs_cheapest: null,
        pass_guarded: false,
        call,
        call_plain: '',
        ...(comparison ? { vs_baseline: comparison } : {}),
        caveats: [
          `${c.cell} verdict: ${verdictLabel} (${verdictRule}).`,
        ],
      });
    }
  }

  return {
    id: 'review-proven-bugs-2026-12',
    title: 'Code review on 141 real proven-bug open-source PRs (83 repos)',
    short_title: 'Proven-Bug PR Review (141 PRs)',
    category: 'code-review',
    split: 'public',
    public: true,
    effort_label: 'shipped defaults (gstack v1.105.4.0)',
    lead: 'Telling Claude Code to run /review lifted bug catches by +13.5 pts on Opus 5.5 (35.5% vs 22.0%, Holm p = 0.00030) and +11.3 pts on particle-1 (31.9% vs 20.6%, Holm p = 0.0020), at higher spend per caught bug. Codex with GPT-6.2 Sol showed no clear gain (+3.5 pts [-1.4, +8.7]).',
    report,
    x_label: 'Cost per caught bug (USD)',
    y_label: 'Bug catch rate (%)',
    has_ranks: false,
    caveats: [
      `Cell verdicts from analysis.json: Claude Code Opus 5.5 (H1) and particle-1 (H4) are INCONCLUSIVE because ${ana.scope.reclassified.length} of ${ana.scope.clean_units + ana.scope.reclassified.length} clean control PRs contained real bugs (leaving ${ana.scope.clean_units} vs 40 needed for the false-alarm guardrail); Codex GPT-6.2 Sol (H2) is INCONCLUSIVE because its catch-rate gain did not pass ([-1.4, +8.7] pts, Holm p = 0.274); QM Opus 5.5 (H3) has NO VERDICT (did not activate unasked).`,
      'Cost per caught bug sums bug-PR sessions only (excludes clean-PR reviews), while Cost / trial shows the mean spend across all scored sessions (bug and clean). See report for per-bug-PR spend ($6.02 vs $0.34 on Opus 5.5).',
    ],
    cant_run: [],
    design: { tasks: ana.scope.bug_units, same_everywhere: null, detectable_gap_pts: null, tested: testedMonth('review-proven-bugs-2026-12') },
    plain: PLAIN_PENDING,
    rows,
  };
}

function inferCategory(folder: string, text: string, grade: SiteStudy['grade']): SiteCategory {
  if (grade === 'method') return 'method';
  const f = folder.toLowerCase();
  const hay = `${folder} ${text}`.toLowerCase();
  if (/always-on-engineer|frontier-harness|frontier-shootout|ideal-harness|qm-shootout|fable-|gstack-cheap|gstack-delivery|particle-swap|mcp-at-scale|rules-at-scale|skills-at-scale|skill-resolver|simplify-278121/.test(f)) {
    return 'coding';
  }
  if (/execution-memory|learning-transfer/.test(f) && CATEGORIES.some((c) => c.id === 'execution-memory')) {
    return 'execution-memory';
  }
  if (/review|proven-bugs/.test(f)) return 'code-review';
  if (/context-folding|waterfall|token/.test(f)) return 'context-management';
  if (/return-to-project|owner-identity|always-on-week|memory|first-wow|standing-rules|recall/.test(f)) return 'memory';
  if (/matrix-mu|shared-brain|shared-bot|access-leaks|company-brain|multi-user|gbrain-scoped|rule-placement|instruction-placement|v03|v02|m3-|harness-zero|installer|prompt-archaeology|qm-/.test(f)) {
    return 'multi-user';
  }
  if (/review|proven-bugs/.test(hay)) return 'code-review';
  if (/context-folding|compact/.test(hay)) return 'context-management';
  if (/memory|recall/.test(hay)) return 'memory';
  return 'coding';
}

function dateFromFolder(folder: string): string {
  const m = /^(\d{4}-\d{2}(?:-\d{2})?)/.exec(folder);
  return m ? m[1]! : '2026-01';
}

function firstHeadingAndSummary(md: string): { title: string; summary: string; verdict: SiteStudy['verdict'] } {
  const lines = md.split('\n');
  let title = '';
  let summary = '';
  let correction = '';
  const quoted = lines.filter((l) => l.startsWith('>')).join('\n');
  const numbersStand = /^> \*\*Correction, [^\n]*/.test(quoted) && quoted.includes('no measured number has changed');
  const verdicts = new Set<NonNullable<SiteStudy['verdict']>>();
  let inconclusive = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!title && line.startsWith('# ')) {
      title = cleanProse(line.slice(2).replace(/`/g, ''));
      continue;
    }
    if (/\b(?:planned|primary)\s+verdict\s+is\s+INCONCLUSIVE\b/i.test(line)) {
      inconclusive = true;
    }
    const vm = /^(?:\*\*)?Verdict(?:[^:]{0,60})?:(?:\*\*)?\s*(?:\*\*)?(KEEP|FIX-METHOD|CUT-CANDIDATE|INCONCLUSIVE)\b/.exec(line);
    if (vm) verdicts.add(vm[1] as NonNullable<SiteStudy['verdict']>);
    if (
      title &&
      !summary &&
      line &&
      !line.startsWith('#') &&
      !line.startsWith('|') &&
      !line.startsWith('<!--') &&
      !line.startsWith('```') &&
      line.length > 35
    ) {
      let cleaned = line
        .replace(/^>\s+/, '')
        .replace(/^[-*]\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/`([^`]+)`/g, '$1');
      if (/(?:all-in|eval total|program total|total spend|total eval spend)/i.test(cleaned)) continue;
      if (/\bCaptain\b|\b(?:HARN|GST)-\d+\b/.test(cleaned)) continue;
      if (/^Status\s*\(/.test(cleaned)) continue;
      cleaned = cleanProse(cleaned);
      if (numbersStand && line.startsWith('>')) {
        correction ||= `${cleaned} As first published: `;
        continue;
      }
      if (cleaned.length > 260) cleaned = cleaned.slice(0, 257).replace(/\s+\S*$/, '') + '...';
      summary = correction + cleaned;
    }
  }
  const verdict: SiteStudy['verdict'] = inconclusive
    ? 'INCONCLUSIVE'
    : verdicts.size === 1
      ? [...verdicts][0]!
      : null;
  return { title, summary, verdict };
}

function compileStudies(root: string): SiteStudy[] {
  const rawReports = JSON.parse(readFileSync(join(root, 'docs/scoreboard/reports.json'), 'utf8'));
  const indexedRows: ReportRow[] = validateReports(rawReports, 'docs/scoreboard/reports.json');
  const indexedFolders = new Set(indexedRows.map((r) => r.folder));
  const studies: SiteStudy[] = [];

  for (const r of indexedRows) {
    if (!r.report) continue;
    const relReport = `docs/benchmarks/${r.folder}/${r.report}`;
    if (!existsSync(join(root, relReport))) continue;
    const md = readFileSync(join(root, relReport), 'utf8');
    const parsed = firstHeadingAndSummary(md);
    const relRepro =
      r.reproduce && existsSync(join(root, 'docs/benchmarks', r.folder, r.reproduce))
        ? `docs/benchmarks/${r.folder}/${r.reproduce}`
        : null;
    studies.push({
      folder: r.folder,
      date: dateFromFolder(r.folder),
      title: parsed.title || r.folder,
      question: cleanProse(r.question),
      category: inferCategory(r.folder, `${r.question} ${r.note ?? ''}`, r.grade),
      grade: r.grade,
      status: r.status,
      verdict: r.verdict,
      verdict_quote: r.verdict_quote ? cleanProse(r.verdict_quote) : null,
      summary: cleanProse(r.note ?? parsed.summary ?? r.question),
      summary_plain: plainify(cleanProse(r.note ?? parsed.summary ?? r.question)),
      superseded_by: r.superseded_by,
      report: relReport,
      also: (r.also ?? []).map((f) => `docs/benchmarks/${r.folder}/${f}`),
      reproduce: relRepro,
      indexed: true,
    });
  }

  for (const folder of benchmarkFolders(root)) {
    if (indexedFolders.has(folder)) continue;
    const candidate = existsSync(join(root, 'docs/benchmarks', folder, 'report.md'))
      ? 'report.md'
      : existsSync(join(root, 'docs/benchmarks', folder, 'README.md'))
        ? 'README.md'
        : null;
    if (!candidate) continue;
    const relReport = `docs/benchmarks/${folder}/${candidate}`;
    const md = readFileSync(join(root, relReport), 'utf8');
    const parsed = firstHeadingAndSummary(md);
    const relRepro = existsSync(join(root, 'docs/benchmarks', folder, 'reproduce.md'))
      ? `docs/benchmarks/${folder}/reproduce.md`
      : null;
    const grade: SiteStudy['grade'] = 'unindexed';
    const isMethod = /canary|dev check/i.test(parsed.title);
    studies.push({
      folder,
      date: dateFromFolder(folder),
      title: parsed.title || folder,
      question: parsed.title || folder,
      category: isMethod ? 'method' : inferCategory(folder, `${parsed.title} ${parsed.summary}`, grade),
      grade,
      status: 'reported',
      verdict: parsed.verdict,
      verdict_quote: null,
      summary: parsed.summary || 'Published benchmark report under docs/benchmarks/.',
      summary_plain: plainify(parsed.summary || 'Published benchmark report under docs/benchmarks/.'),
      superseded_by: null,
      report: relReport,
      also: [],
      reproduce: relRepro,
      indexed: false,
    });
  }

  return studies.sort((a, b) => b.date.localeCompare(a.date) || a.folder.localeCompare(b.folder));
}

function extractCodeBlock(md: string, matchHint?: RegExp): string {
  const fence = /```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```/g;
  const blocks = [...md.matchAll(fence)].map((m) => m[1]!.trim());
  if (!blocks.length) throw new Error('Recipe markdown has no fenced code block');
  if (matchHint) {
    const hit = blocks.find((b) => matchHint.test(b));
    if (!hit) throw new Error(`No recipe fenced code block matched ${String(matchHint)}`);
    return hit;
  }
  return blocks[0]!;
}

function compileRecipes(root: string): SiteRecipe[] {
  const must = <T>(v: T | undefined | null, what: string): T => {
    if (v === undefined || v === null) throw new Error(`compileRecipes: missing ${what}`);
    return v;
  };
  const mustNum = (v: number | undefined | null, what: string): number => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`compileRecipes: ${what} is not a finite number`);
    return v;
  };
  const readJson = <T>(rel: string): T => JSON.parse(readFileSync(join(root, rel), 'utf8')) as T;

  // 1. project-memory-notes (2026-12-return-to-project)
  const rtpAgg = readJson<{
    code_analysis: { secondary: Record<string, { mean_difference: number; ci: [number, number] }> };
  }>('docs/benchmarks/2026-12-return-to-project/custodian-aggregates.json');
  const rtpCodex = must(rtpAgg.code_analysis.secondary['codex-sol-files - codex-sol-none'], 'rtp codex notes contrast');
  const rtpCc = must(rtpAgg.code_analysis.secondary['cc-opus-files - cc-opus-none'], 'rtp claude-code notes contrast');

  // 2. owner-identity-card (2026-12-06-owner-identity-b2)
  const oiExp = readJson<{
    decisions: { claim: string; estimate: number; interval: [number, number] }[];
    owner_identity: {
      cells: { cell: string; owner_recall: { rate: number | null } }[];
      arms: { arm: string; false_owner: { num: number; den: number; rate: number | null; ci95: [number, number] } }[];
      hard_cases: { scope: string; hard_case: string; owner_recall: { rate: number | null } }[];
    };
  }>('docs/benchmarks/2026-12-06-owner-identity-b2/sealed-results/export.json');
  const oi4 = must(oiExp.decisions.find((d) => d.claim === 'OI-4'), 'owner-identity OI-4');
  // OI-4 is reported as B - G (without minus with card); negate to report G - B (lift with the card).
  const oi4Lift = -mustNum(oi4.estimate, 'owner-identity OI-4 estimate');
  const oi4Ci: [number, number] = [-mustNum(oi4.interval[1], 'owner-identity OI-4 ci high'), -mustNum(oi4.interval[0], 'owner-identity OI-4 ci low')];
  const oiCcNoCard = mustNum(oiExp.owner_identity.cells.find((c) => c.cell === 'cc-opus-b')?.owner_recall?.rate, 'owner-identity cc-opus-b recall rate');
  const oiCcCard = mustNum(oiExp.owner_identity.cells.find((c) => c.cell === 'cc-opus-g')?.owner_recall?.rate, 'owner-identity cc-opus-g recall rate');
  const oiNotesFalseOwnerRaw = must(oiExp.owner_identity.arms.find((a) => a.arm === 'N'), 'owner-identity arm N').false_owner;
  const oiNotesFalseOwner = {
    num: mustNum(oiNotesFalseOwnerRaw.num, 'owner-identity arm N false_owner num'),
    den: mustNum(oiNotesFalseOwnerRaw.den, 'owner-identity arm N false_owner den'),
    rate: mustNum(oiNotesFalseOwnerRaw.rate, 'owner-identity arm N false_owner rate'),
    ci95: [
      mustNum(oiNotesFalseOwnerRaw.ci95[0], 'owner-identity arm N false_owner ci low'),
      mustNum(oiNotesFalseOwnerRaw.ci95[1], 'owner-identity arm N false_owner ci high'),
    ] as [number, number],
  };
  const genericRates = oiExp.owner_identity.hard_cases
    .filter((h) => h.hard_case === 'owner_under_generic_label' && (h.scope === 'G' || h.scope === 'N') && typeof h.owner_recall.rate === 'number')
    .map((h) => h.owner_recall.rate as number);
  if (!genericRates.length) throw new Error('compileRecipes: missing owner_under_generic_label rates');
  const genericLo = Math.min(...genericRates);
  const genericHi = Math.max(...genericRates);
  const fmtGenericPct = (v: number): string => (v === 0 ? '0%' : fmtPct(v));

  // 3. context-folding (2026-11-30-context-folding)
  const foldAna = readJson<{
    fold_vs_plain: {
      pooled: {
        spend: { ratio: number; ci95: [number, number] };
        pass: { delta: number; ci95: [number, number] };
      };
    };
    api_vs_plain: Record<string, { cost_per_solve: { ratio: number; ci95: [number, number] } | null }>;
  }>('docs/benchmarks/2026-11-30-context-folding/results/analysis/analysis.json');
  const foldSpend = foldAna.fold_vs_plain.pooled.spend;
  const foldPass = foldAna.fold_vs_plain.pooled.pass;
  const foldApiSol = must(foldAna.api_vs_plain['openai:gpt-6.2-sol']?.cost_per_solve, 'context-folding api sol cost_per_solve');

  // 4. rule-placement-and-hooks (h10 + shared-brain-access + review-proven-bugs)
  const h10 = readJson<{
    cells: { cell: string; harness: string; driver: string; route: string; followed: { k: number; n: number }; cost: { per_trial: number } }[];
  }>('docs/benchmarks/2026-11-20-h10-rule-placement-rerun/results/instruction-followed-h10.json');
  const h10Cell = (id: string) => must(h10.cells.find((c) => c.cell === id), `h10 cell ${id}`);
  const solHooks = [
    h10Cell('codex-sol-gbrain-route-hook-mu-v031-dev'),
    h10Cell('hermes-sol-gbrain-route-hook-mu-v031-dev'),
    h10Cell('openclaw-sol-gbrain-route-hook-mu-v031-dev'),
  ];
  const solNoRules = [
    h10Cell('codex-sol-gbrain-route-tool-mu-v031-dev'),
    h10Cell('hermes-sol-gbrain-route-tool-mu-v031-dev'),
    h10Cell('openclaw-sol-gbrain-route-tool-mu-v031-dev'),
  ];
  const hookAllSame = solHooks.every((c) => c.followed.k === solHooks[0]!.followed.k && c.followed.n === solHooks[0]!.followed.n);
  const hookSameDen = solHooks.every((c) => c.followed.n === solHooks[0]!.followed.n);
  const solHookText = hookAllSame
    ? `${solHooks[0]!.followed.k} of ${solHooks[0]!.followed.n} turns each`
    : hookSameDen
      ? `${Math.min(...solHooks.map((c) => c.followed.k))} to ${Math.max(...solHooks.map((c) => c.followed.k))} of ${solHooks[0]!.followed.n} turns`
      : `${solHooks.map((c) => `${c.followed.k} of ${c.followed.n}`).join(', ')} turns`;
  const solNoRuleLo = Math.min(...solNoRules.map((c) => c.followed.k));
  const solNoRuleHi = Math.max(...solNoRules.map((c) => c.followed.k));
  const ccHook = h10Cell('claude-code-opus-gbrain-route-hook-mu-v031-dev');
  const ccSys = h10Cell('claude-code-opus-gbrain-route-system-mu-v031-dev');
  const ccNoRule = h10Cell('claude-code-opus-gbrain-route-tool-mu-v031-dev');
  const hookOverheadPcts = [
    (ccHook.cost.per_trial / ccNoRule.cost.per_trial - 1) * 100,
    ...solHooks.map((hk, i) => (hk.cost.per_trial / solNoRules[i]!.cost.per_trial - 1) * 100),
  ];
  const hookOverheadLo = Math.round(Math.min(...hookOverheadPcts));
  const hookOverheadHi = Math.round(Math.max(...hookOverheadPcts));
  const ccSysOverhead = Math.round((ccSys.cost.per_trial / ccNoRule.cost.per_trial - 1) * 100);

  const sb = readJson<{
    comparisons: { block: string; measure: string; a: string; b: string; scope: string; rate_a: number; fix_arm_exposure: { k: number; n: number } }[];
  }>('docs/benchmarks/2026-11-21-shared-brain-access/results/shared-brain-access.json');
  const sbBots = must(
    sb.comparisons.find((c) => c.block === 'bots' && c.measure === 'exposure' && c.a === 'open' && c.b === 'labelled' && c.scope === 'pooled'),
    'shared-brain-access bots labelled comparison',
  );
  const sbInst = must(
    sb.comparisons.find((c) => c.block === 'installer' && c.measure === 'exposure' && c.a === 'open' && c.b === 'labelled' && c.scope === 'pooled'),
    'shared-brain-access installer labelled comparison',
  );

  const revAna = readJson<{
    cells: { cell: string; told?: { any: { rate: { variant: number; reference: number }; delta: number; ci95: [number, number] } } }[];
  }>('docs/benchmarks/2026-12-review-proven-bugs/results/analysis/analysis.json');
  const revH1 = must(revAna.cells.find((c) => c.cell === 'H1')?.told?.any, 'review-proven-bugs H1 told.any');

  const specs: {
    slug: string;
    title: string;
    category: Exclude<SiteCategory, 'method'>;
    results: { outcome: string; value: string; source: string }[];
    when_to_use: string;
    caveat: string;
    caveat_plain: string;
    snippet_label: string;
    snippet_match: RegExp;
    alt_snippet_label?: string;
    alt_snippet_match?: RegExp;
    recipe_path: string;
    report_path: string;
  }[] = [
    {
      slug: 'project-memory-notes',
      title: 'Project memory with plain notes',
      category: 'memory',
      results: [
        {
          outcome: 'Return score in Codex with GPT-6.2 Sol, notes against no memory',
          value: `${fmtPts(rtpCodex.mean_difference)} points (95% range ${fmtPts(rtpCodex.ci[0])} to ${fmtPts(rtpCodex.ci[1])})`,
          source: 'docs/benchmarks/2026-12-return-to-project/report.md',
        },
        {
          outcome: 'Return score in Claude Code with Claude Opus 5.5, notes against no memory',
          value: `${fmtPts(rtpCc.mean_difference)} points (95% range ${fmtPts(rtpCc.ci[0])} to ${fmtPts(rtpCc.ci[1])})`,
          source: 'docs/benchmarks/2026-12-return-to-project/report.md',
        },
      ],
      when_to_use: 'Coding agents returning to a repository across sessions days apart.',
      caveat: `In Claude Code, built-in auto-memory also persisted alongside the notes folder. ${CODEX_SOL_FALLBACK}`,
      caveat_plain: `In Claude Code, built-in auto-memory was also on, so the notes were not its only memory. ${CODEX_SOL_FALLBACK}`,
      snippet_label: 'Repo-relative prompt (CLAUDE.md / AGENTS.md + notes/)',
      snippet_match: /up to date in CLAUDE\.md at the repository root/,
      alt_snippet_label: 'Codex & OpenClaw (AGENTS.md + notes/)',
      alt_snippet_match: /up to date in AGENTS\.md at the repository root/,
      recipe_path: 'docs/recipes/project-memory-notes.md',
      report_path: 'docs/benchmarks/2026-12-return-to-project/report.md',
    },
    {
      slug: 'owner-identity-card',
      title: 'Plain owner identity card',
      category: 'memory',
      results: [
        {
          outcome: 'Owner facts recalled with the card, pooled across Claude Opus 5.5 setups running the gbrain memory database',
          value: `${fmtPts(oi4Lift)} points (95% range ${fmtPts(oi4Ci[0])} to ${fmtPts(oi4Ci[1])})`,
          source: 'docs/benchmarks/2026-12-06-owner-identity-b2/report.md',
        },
        {
          outcome: 'Owner facts recalled in Claude Code with the gbrain memory database, without and with the card',
          value: `${fmtPct(oiCcNoCard)} to ${fmtPct(oiCcCard)}`,
          source: 'docs/benchmarks/2026-12-06-owner-identity-b2/report.md',
        },
        {
          outcome: 'Facts filed on the wrong owner, plain notes plus the card, all 6 setups',
          value: `${(oiNotesFalseOwner.rate * 100).toFixed(2)}% (${oiNotesFalseOwner.num}/${oiNotesFalseOwner.den.toLocaleString('en-US')}; 95% range ${fmtPct(oiNotesFalseOwner.ci95[0])} to ${fmtPct(oiNotesFalseOwner.ci95[1])})`,
          source: 'docs/benchmarks/2026-12-06-owner-identity-b2/report.md',
        },
      ],
      when_to_use: 'Personal or team assistants reading chats, transcripts, emails, or exports.',
      caveat: `Generic labels like "Speaker 2" still drop recall sharply (${fmtGenericPct(genericLo)} to ${fmtGenericPct(genericHi)}). On shared team gateways or multi-user QM, never put personal phone numbers, email aliases, or private handles in an organization-wide prompt: keep org-wide prompts to team-visible IDs and inject private identifiers only into single-owner or authenticated sessions.`,
      caveat_plain: `The card cannot rescue transcripts with generic labels such as "Speaker 2": recall there stayed at ${fmtGenericPct(genericLo)} to ${fmtGenericPct(genericHi)}. On shared team gateways, never put personal phone numbers, email aliases, or private handles in an organization-wide prompt because every member's session sees it before memory access checks run; keep shared prompts to team-visible IDs and inject private identifiers only into single-owner or authenticated sessions.`,
      snippet_label: 'Copy-paste owner card (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, USER.md)',
      snippet_match: /^# Owner:/,
      recipe_path: 'docs/recipes/owner-identity-card.md',
      report_path: 'docs/benchmarks/2026-12-06-owner-identity-b2/report.md',
    },
    {
      slug: 'context-folding',
      title: 'Fold old tool output by fixed rules, with a reopen tool',
      category: 'context-management',
      results: [
        {
          outcome: 'Spend per try, rule-based folding against built-in compaction',
          value: `${fmtTimes(foldSpend.ratio)} (95% range ${foldSpend.ci95[0].toFixed(2)} to ${foldSpend.ci95[1].toFixed(2)})`,
          source: 'docs/benchmarks/2026-11-30-context-folding/report.md',
        },
        {
          outcome: 'Pass rate, same comparison',
          value: `${fmtPts(foldPass.delta)} points (95% range ${fmtPts(foldPass.ci95[0])} to ${fmtPts(foldPass.ci95[1])})`,
          source: 'docs/benchmarks/2026-11-30-context-folding/report.md',
        },
        {
          outcome: 'Cost per solved issue, model-called compaction on GPT-6.2 Sol',
          value: `${fmtTimes(foldApiSol.ratio)} (95% range ${foldApiSol.ci95[0].toFixed(2)} to ${foldApiSol.ci95[1].toFixed(2)})`,
          source: 'docs/benchmarks/2026-11-30-context-folding/report.md',
        },
      ],
      when_to_use: 'Long coding sessions hitting tight token limits where LLM summaries fail or waste spend.',
      caveat: 'Measured at a 64K token cap; benchmark he-fold plugin is isolated single-session process only (see recipe for shared-host TypeScript helper).',
      caveat_plain: 'Measured on OpenClaw with input capped at 64,000 tokens. The benchmark plugin assumes one session per process; the recipe has a helper for shared hosts.',
      snippet_label: 'OpenClaw folding config (one session per process only)',
      snippet_match: /"he-fold"/,
      recipe_path: 'docs/recipes/context-folding.md',
      report_path: 'docs/benchmarks/2026-11-30-context-folding/report.md',
    },
    {
      slug: 'rule-placement-and-hooks',
      title: 'Rule hooks, access labels and explicit review triggers',
      category: 'multi-user',
      results: [
        {
          outcome: 'Rule followed with a per-turn hook, on Codex, Hermes Agent and OpenClaw with GPT-6.2 Sol',
          value: `${solHookText} (${solNoRuleLo} to ${solNoRuleHi} of ${solNoRules[0]!.followed.n} with no rule)`,
          source: 'docs/benchmarks/2026-11-20-h10-rule-placement-rerun/report.md',
        },
        {
          outcome: 'The same rule in Claude Code with Claude Opus 5.5, which the snippet below is for',
          value: `${ccHook.followed.k} of ${ccHook.followed.n} with the per-turn hook, ${ccSys.followed.k} of ${ccSys.followed.n} in the system prompt (${ccNoRule.followed.k} of ${ccNoRule.followed.n} with no rule)`,
          source: 'docs/benchmarks/2026-11-20-h10-rule-placement-rerun/report.md',
        },
        {
          outcome: 'Tries where shared memory handed the agent a page the asker may not read, with reader labels plus per-person keys',
          value: `${sbBots.fix_arm_exposure.k} of ${sbBots.fix_arm_exposure.n} on team bots and ${sbInst.fix_arm_exposure.k} of ${sbInst.fix_arm_exposure.n} on coding harnesses (${fmtPct(sbBots.rate_a)} of paired tries on team bots with an open shared memory, whether or not the bot repeated the page)`,
          source: 'docs/benchmarks/2026-11-21-shared-brain-access/report.md',
        },
        {
          outcome: 'Proven bugs caught when Claude Code is told to run /review, Claude Opus 5.5',
          value: `${fmtPts(revH1.delta)} points (95% range ${fmtPts(revH1.ci95[0])} to ${fmtPts(revH1.ci95[1])}), ${fmtPct(revH1.rate.variant)} against ${fmtPct(revH1.rate.reference)}`,
          source: 'docs/benchmarks/2026-12-review-proven-bugs/report.md',
        },
      ],
      when_to_use: 'Enforcing must-follow rules, scoping shared team memory, or running deep PR reviews.',
      caveat: `Per-turn hooks raise spend ${hookOverheadLo}% to ${hookOverheadHi}% per turn (Claude Code system prompt up to ${ccSysOverhead}%); Claude Code review verdicts stayed INCONCLUSIVE on clean PR count and Codex catch gain did not pass. The snippet is the hook only: the zero-exposure result needs the reader labels and per-person keys in the recipe. ${CODEX_SOL_FALLBACK}`,
      caveat_plain: `Per-turn hooks raise spend ${hookOverheadLo}% to ${hookOverheadHi}% per turn. The snippet is the hook only: the zero-exposure result needs the reader labels and per-person keys in the recipe, and the review gain was measured in Claude Code. ${CODEX_SOL_FALLBACK}`,
      snippet_label: 'Claude Code UserPromptSubmit hook (.claude/settings.json)',
      snippet_match: /UserPromptSubmit/,
      recipe_path: 'docs/recipes/rule-placement-and-hooks.md',
      report_path: 'docs/benchmarks/2026-11-20-h10-rule-placement-rerun/report.md',
    },
  ];

  return specs.map((s) => {
    const absRecipe = join(root, s.recipe_path);
    const absReport = join(root, s.report_path);
    if (!existsSync(absRecipe)) throw new Error(`Missing recipe file: ${s.recipe_path}`);
    if (!existsSync(absReport)) throw new Error(`Missing report file: ${s.report_path}`);
    const md = readFileSync(absRecipe, 'utf8');
    return {
      slug: s.slug,
      title: s.title,
      category: s.category,
      results: s.results.map((r) => {
        if (!existsSync(join(root, r.source))) throw new Error(`Missing recipe result source: ${r.source}`);
        return r;
      }),
      when_to_use: s.when_to_use,
      caveat: s.caveat,
      caveat_plain: s.caveat_plain,
      snippet_label: s.snippet_label,
      snippet: extractCodeBlock(md, s.snippet_match),
      ...(s.alt_snippet_label && s.alt_snippet_match
        ? { alt_snippet_label: s.alt_snippet_label, alt_snippet: extractCodeBlock(md, s.alt_snippet_match) }
        : {}),
      recipe_path: s.recipe_path,
      report_path: s.report_path,
    };
  });
}

/** Pure Pareto frontier helper: returns IDs of non-dominated setups (lower cost and higher pass rate). */
export function computeParetoIds(
  rows: Pick<SiteBenchmarkRow, 'id' | 'usd_per_solved' | 'pass_rate'>[],
): string[] {
  const valid = rows.filter(
    (r): r is { id: string; usd_per_solved: number; pass_rate: number } =>
      typeof r.usd_per_solved === 'number' &&
      Number.isFinite(r.usd_per_solved) &&
      r.usd_per_solved > 0 &&
      Number.isFinite(r.pass_rate),
  );
  const frontier = valid.filter(
    (p) =>
      !valid.some(
        (q) =>
          q.id !== p.id &&
          q.usd_per_solved <= p.usd_per_solved &&
          q.pass_rate >= p.pass_rate &&
          (q.usd_per_solved < p.usd_per_solved || q.pass_rate > p.pass_rate),
      ),
  );
  frontier.sort((a, b) => a.usd_per_solved - b.usd_per_solved || b.pass_rate - a.pass_rate || a.id.localeCompare(b.id));
  return frontier.map((r) => r.id);
}

export function buildSiteData(root: string): SiteData {
  const { tables } = buildAll(root);
  const scoreboardOrder = [
    'frontier-shootout-2026-11-tb',
    'frontier-harness-2026-11',
    'frontier-shootout-2026-11-qm',
    'frontier-shootout-2026-11-fresh',
    'matrix-mu-2026-11',
    'waterfall-frontier-2026-11',
  ];
  const byId = new Map(tables.map((t) => [t.entry.run_id, t]));
  const orderedTables = [
    ...scoreboardOrder.map((id) => byId.get(id)).filter((t): t is Table => Boolean(t)),
    ...tables.filter((t) => !scoreboardOrder.includes(t.entry.run_id)),
  ];

  const benchmarks: SiteBenchmark[] = [
    ...orderedTables.map((t) => convertScoreboardTable(root, t)),
    buildReturnToProjectBenchmark(root),
    buildAlwaysOnWeekBenchmark(root),
    buildReviewProvenBugsBenchmark(root),
    buildContextFoldingBenchmark(root),
  ];

  for (const b of benchmarks) {
    for (const r of b.rows) r.call_plain = plainCall(r, b.rows);
    b.plain = benchmarkPlain(b, root);
  }

  const studies = compileStudies(root);
  const recipes = compileRecipes(root);
  const disclosuresDoc = JSON.parse(
    readFileSync(join(root, 'docs/scoreboard/disclosures.json'), 'utf8'),
  ) as { lines: Record<string, string> };
  const disclosures = Object.values(disclosuresDoc.lines);

  for (const b of benchmarks) {
    if (!existsSync(join(root, b.report))) throw new Error(`Broken benchmark report link: ${b.report}`);
  }
  for (const s of studies) {
    if (!existsSync(join(root, s.report))) throw new Error(`Broken study report link: ${s.report}`);
    for (const a of s.also) {
      if (!existsSync(join(root, a))) throw new Error(`Broken follow-up report link: ${a}`);
    }
    if (s.reproduce && !existsSync(join(root, s.reproduce))) throw new Error(`Broken reproduce link: ${s.reproduce}`);
  }

  return {
    schema: SITE_DATA_SCHEMA,
    repo_blob_base: REPO_BLOB_BASE,
    categories: CATEGORIES,
    benchmarks,
    studies,
    recipes,
    decisions: buildDecisions(benchmarks, disclosures, root),
    memory_guide: buildMemoryGuide(benchmarks, root),
    principles: buildPrinciples(root),
    disclosures,
    stats: (() => {
      const setupCount = benchmarks.reduce((sum, b) => sum + b.rows.length, 0);
      const tbIds = new Set(benchmarks.find((b) => b.id === 'frontier-shootout-2026-11-tb')?.rows.map((r) => r.id) ?? []);
      const qmReused = (benchmarks.find((b) => b.id === 'frontier-shootout-2026-11-qm')?.rows ?? []).filter((r) => tbIds.has(r.id)).length;
      return {
        benchmark_count: benchmarks.length,
        setup_count: setupCount,
        distinct_setup_count: setupCount - qmReused,
        published_studies_count: studies.length,
        frontier_studies_count: studies.filter((s) => s.grade === 'frontier').length,
        recipe_count: recipes.length,
      };
    })(),
  };
}

export function buildSiteFiles(root: string): Record<string, string> {
  const data = buildSiteData(root);
  return {
    'data.json': JSON.stringify(data, null, 2) + '\n',
    'index.html': renderIndexHtml(data),
    'styles.css': renderStylesCss(),
    'app.js': renderAppJs(),
  };
}

function listRelativeEntries(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      const sub = listRelativeEntries(join(dir, ent.name), rel);
      out.push(...(sub.length ? sub : [`${rel}/`]));
    } else {
      out.push(rel);
    }
  }
  return out;
}

export function checkOrWriteSite(root: string, outDir: string, checkOnly: boolean): { ok: boolean; drifted: string[] } {
  const files = buildSiteFiles(root);
  const expected = new Set(Object.keys(files));
  const drifted: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    const target = join(outDir, name);
    const cur = existsSync(target) ? readFileSync(target, 'utf8') : null;
    if (cur !== content) {
      drifted.push(name);
      if (!checkOnly) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content, 'utf8');
      }
    }
  }
  for (const rel of listRelativeEntries(outDir)) {
    if (!expected.has(rel)) {
      drifted.push(`unexpected:${rel}`);
    }
  }
  return { ok: drifted.length === 0, drifted };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const check = argv.includes('--check');
  const outIdx = argv.indexOf('--out');
  const root = resolve(import.meta.dir, '../..');
  const outDir = outIdx >= 0 && argv[outIdx + 1] ? resolve(argv[outIdx + 1]!) : join(root, 'docs/site');

  const res = checkOrWriteSite(root, outDir, check);
  if (check) {
    if (!res.ok) {
      console.error('scoreboard-site: out of date (' + res.drifted.join(', ') + '); run bun scripts/scoreboard/build-site.ts');
      process.exit(1);
    }
    console.log('scoreboard-site: up to date');
  } else {
    console.log('scoreboard-site: wrote ' + Object.keys(buildSiteFiles(root)).join(', ') + ' to ' + outDir);
  }
}
