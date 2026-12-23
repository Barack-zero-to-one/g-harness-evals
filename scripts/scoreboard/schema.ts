// Scoreboard entry: one per run on docs/scoreboard.md. An entry names where each number lives in the
// run's committed results files and holds no numbers itself; validateEntry refuses any numeric value
// except a field's unit scale.

import { isTimeoutRule, TIMEOUT_RULE_PROBLEM, type TimeoutRule } from '../matrix-analysis.ts';

export interface Source { file: string; path: string; scale?: number; per?: Source }

export const CELL_FIELDS = ['passes', 'scored', 'pass_rate', 'pass_ci95', 'usd_per_solved', 'usd_per_solved_ci95', 'usd_per_trial', 'wall_median_s'] as const;
export type CellField = (typeof CELL_FIELDS)[number];
export type OptionalCellField = 'usd_per_solved_interval_basis';

export const CALL_WORD = /^(can't tell apart|can't tell: no room to improve|behind|ahead|within \d+ points)$/;

export interface EntryCell {
  id: string;
  harness: string;
  version: string;
  model: string;
  caveats?: string[];
  /** Where the first-published figures are, when a dated correction changed the run's own analysis, so the site marks the row. */
  first_published?: { pass_rate: Source; usd_per_solved: Source };
  overrides?: Partial<Record<CellField | OptionalCellField, Source>>;
}

export const USE_CASES = [['codegen', 'Codegen'], ['personal-brain', 'Personal brain'], ['company-brain', 'Company brain']] as const;
export type UseCase = (typeof USE_CASES)[number][0];
export interface CantRun { harness: string; model: string; reason: string }
// Where a main entry's paired cost ratios come from: the run's committed trial records (one JSON object per line, in one
// file or in several, such as one per shard), timeout_rule (the rule the run's plan registered for a trial that hit its
// time limit but passed its tests, scripts/matrix-analysis.ts), the optional list of trial ids scored as fails whatever their grade, extra spend fields added to each record's usage.usd,
// and the bootstrap seed and draw count, read from the run's own analysis file so the entry holds no numbers.
// scripts/scoreboard/paired-cost.ts reads the trial records into docs/scoreboard/paired-cost/<run id>.json; build.ts reads that.
// correction names a published correction the costs are taken after: regrade reruns scripts/corrections/regrade-sensitivity.ts
// with that rule, and reservations reruns scripts/corrections/reservation-cost.ts in that layout so each record's
// usage.usd_reserved is left out. cut names a later correction that reruns scripts/corrections/harbor-cut.ts on the run, so
// the charges of requests the egress sidecar cut at 15 s come off each record's spend. analysis names the run's analysis
// cells (each with id, cost.unrecorded_usd and safety_stops.trial_ids): their safety-stopped trials are scored as fails,
// and the metered spend no trial record holds, which the analysis counts in the cell's cost, is spread over the cell's
// tasks in proportion to their recorded spend. An extra_usd field written -name is taken off instead of added.
export interface PairedCostCorrection { label: string; link: string; regrade?: 'withhold' | 'v031' | 'both'; reservations?: 'harbor' | 'matrix'; cut?: { label: string; link: string } }
export interface PairedCostSource { trials: string | string[]; timeout_rule: TimeoutRule; lookup_fails?: string; extra_usd?: string[]; correction?: PairedCostCorrection; analysis?: Source; seed: Source; draws: Source; archived_table_sha256?: string; archived_trials_tree_sha256?: string; archived_config_sha256?: string }

export const EFFORT_MODES = ['effort-pinned', 'shipped-default'] as const;
export type EffortMode = (typeof EFFORT_MODES)[number];
export interface EffortSetting {
  mode: EffortMode;
  label: string;
  detail?: string;
}

export interface Entry {
  schema: 'harness-evals/scoreboard-entry@1';
  run_id: string;
  report: string;
  role: 'main' | 'other';
  results_pr: string;
  claim_check: { pr: string; reader: string } | null;
  task_set: { id: string; label: string; split: 'dev' | 'held-out'; public: boolean };
  use_case: UseCase;
  effort: EffortSetting & { by_model?: Record<string, EffortSetting> };
  cant_run?: CantRun[];
  tasks?: Source;
  /** When absent, a main entry counts these tasks from its per-task cost table (build.ts sameEverywhere). */
  same_everywhere?: Source[];
  mdd?: Source;
  mdd_holm?: Source;
  // family.a and family.b name each comparison's cell id fields, or build it from them as a template such as
  // "{model}-{harnesses[0]}". between: 'models' marks a family that compares models in the same harness (each model
  // against one comparator model), so calls name the other model instead of the other harness. verdict_key names the
  // comparison's own verdict field when it is not "verdict".
  family: Source & { label: string; kind?: 'verdict' | 'cost_per_trial'; interval?: string; a?: string; b?: string; between?: 'harnesses' | 'models'; verdict_key?: string; verdict?: Source; words?: Record<string, string> };
  secondary?: Source;
  paired_cost?: PairedCostSource;
  lead_note: string;
  verdict?: { word: 'KEEP' | 'FIX-METHOD' | 'CUT-CANDIDATE'; quote: string };
  fields: Record<CellField, Source>;
  cells: EntryCell[];
  caveats: string[];
  disclosures: string[];
}

const numbersIn = (v: unknown, path: string, allowed: (path: string) => boolean = () => false): string[] => {
  if (typeof v === 'number') return allowed(path) ? [] : [path];
  if (Array.isArray(v)) return v.flatMap((x, i) => numbersIn(x, `${path}[${i}]`, allowed));
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => numbersIn(x, `${path}.${k}`, allowed));
  return [];
};

export function validateEntry(e: unknown, where: string): Entry {
  const errors: string[] = numbersIn(e, where, (p) => p.endsWith('.scale')).map((p) => `${p}: entries hold no numbers; point at a results file instead`);
  const x = e as Entry;
  if (x?.schema !== 'harness-evals/scoreboard-entry@1') errors.push(`${where}: schema must be harness-evals/scoreboard-entry@1`);
  for (const k of ['run_id', 'report', 'results_pr', 'lead_note'] as const) if (typeof x?.[k] !== 'string' || !x[k]) errors.push(`${where}: ${k} is required`);
  if (x?.claim_check !== null && (!x?.claim_check || typeof x.claim_check !== 'object' || Array.isArray(x.claim_check) || typeof x.claim_check.pr !== 'string' || !x.claim_check.pr.trim() || typeof x.claim_check.reader !== 'string' || !x.claim_check.reader.trim())) errors.push(`${where}: claim_check must be null or { pr, reader } with non-empty strings`);
  if (x?.role !== 'main' && x?.role !== 'other') errors.push(`${where}: role must be main or other`);
  if (!USE_CASES.some(([id]) => id === x?.use_case)) errors.push(`${where}: use_case must be one of ${USE_CASES.map(([id]) => id).join(', ')}`);
  const checkEffort = (ef: EffortSetting | undefined, at: string) => {
    if (!ef || !EFFORT_MODES.includes(ef.mode)) errors.push(`${at}.mode must be effort-pinned or shipped-default`);
    if (typeof ef?.label !== 'string' || !ef.label.trim()) errors.push(`${at}.label is required`);
    if (ef?.detail !== undefined && (typeof ef.detail !== 'string' || !ef.detail.trim())) errors.push(`${at}.detail must be a non-empty string`);
  };
  checkEffort(x?.effort, `${where}: effort`);
  if (x?.effort?.by_model !== undefined) {
    if (!x.effort.by_model || typeof x.effort.by_model !== 'object' || Array.isArray(x.effort.by_model)) {
      errors.push(`${where}: effort.by_model must be a map from model name to effort setting`);
    } else {
      const models = new Set(Array.isArray(x?.cells) ? x.cells.map((c) => (c && typeof c === 'object' ? (c as { model?: unknown }).model : undefined)).filter((m): m is string => typeof m === 'string') : []);
      for (const [m, ef] of Object.entries(x.effort.by_model)) {
        if (!models.has(m)) errors.push(`${where}: effort.by_model names unknown model ${m}`);
        checkEffort(ef, `${where}: effort.by_model[${m}]`);
      }
    }
  }
  if (x?.cant_run !== undefined && (!Array.isArray(x.cant_run) || x.cant_run.some((c) => ['harness', 'model', 'reason'].some((k) => typeof (c as unknown as Record<string, unknown>)?.[k] !== 'string' || !(c as unknown as Record<string, string>)[k])))) errors.push(`${where}: cant_run must be a list of { harness, model, reason } strings`);
  if (x?.role === 'main') for (const k of ['tasks', 'mdd', 'paired_cost'] as const) if (!x[k]) errors.push(`${where}: a main entry needs ${k}`);
  const pc = x?.paired_cost;
  if (pc) {
    const inRun = (f: unknown) => typeof f === 'string' && f !== '' && !f.startsWith('/') && !f.split('/').includes('..');
    if (!(Array.isArray(pc.trials) ? pc.trials.length > 0 && pc.trials.every(inRun) : inRun(pc.trials))) errors.push(`${where}: paired_cost.trials must name the run's trial records file, inside the run folder, or a list of such files`);
    if (!isTimeoutRule(pc.timeout_rule)) errors.push(`${where}: paired_cost.${TIMEOUT_RULE_PROBLEM}`);
    if (Array.isArray(pc.trials) && pc.correction) errors.push(`${where}: paired_cost.correction needs a single trials file`);
    if (pc.lookup_fails !== undefined && !inRun(pc.lookup_fails)) errors.push(`${where}: paired_cost.lookup_fails must name a file inside the run folder`);
    if (pc.extra_usd !== undefined && (!Array.isArray(pc.extra_usd) || !pc.extra_usd.every((f) => typeof f === 'string' && /^-?[a-z_]+(\.[a-z_]+)*$/.test(f)))) errors.push(`${where}: paired_cost.extra_usd must be a list of dotted field names, each optionally after -`);
    if (pc.analysis !== undefined && (!pc.analysis?.file || !pc.analysis?.path || !inRun(pc.analysis.file))) errors.push(`${where}: paired_cost.analysis needs file and path, inside the run folder`);
    for (const k of ['seed', 'draws'] as const) if (!pc[k]?.file || !pc[k]?.path) errors.push(`${where}: paired_cost.${k} needs file and path`);
    for (const k of ['archived_table_sha256', 'archived_trials_tree_sha256', 'archived_config_sha256'] as const) if (pc[k] !== undefined && (typeof pc[k] !== 'string' || !/^[0-9a-f]{64}$/.test(pc[k]))) errors.push(`${where}: paired_cost.${k} must be 64 lowercase hex characters`);
    const c = pc.correction;
    if (c !== undefined && (typeof c?.label !== 'string' || !c.label || typeof c.link !== 'string' || !c.link.startsWith('docs/corrections/') || c.link.split('/').includes('..')
      || (c.regrade !== undefined && !['withhold', 'v031', 'both'].includes(c.regrade)) || (c.reservations !== undefined && !['harbor', 'matrix'].includes(c.reservations))
      || (c.regrade === undefined && c.reservations === undefined)
      || (c.cut !== undefined && (typeof c.cut?.label !== 'string' || !c.cut.label || typeof c.cut.link !== 'string' || !c.cut.link.startsWith('docs/corrections/') || c.cut.link.split('/').includes('..'))))) errors.push(`${where}: paired_cost.correction needs a label, a link under docs/corrections/, and a regrade rule (withhold, v031 or both) or a reservations layout (harbor or matrix)`);
  }
  if (x?.role === 'other' && x.verdict) errors.push(`${where}: only a main entry carries a verdict`);
  if (x?.family?.kind !== undefined && x.family.kind !== 'verdict' && x.family.kind !== 'cost_per_trial') errors.push(`${where}: family.kind must be verdict or cost_per_trial`);
  if (x?.family?.between !== undefined && x.family.between !== 'harnesses' && x.family.between !== 'models') errors.push(`${where}: family.between must be harnesses or models`);
  if (x?.family?.kind === 'cost_per_trial' && !x.family.interval) errors.push(`${where}: a cost_per_trial family needs interval, the path to each contrast's 95% range`);
  if (x?.family?.verdict && (!x.family.verdict.file || !x.family.verdict.path)) errors.push(`${where}: family.verdict needs file and path`);
  for (const [k, w] of Object.entries(x?.family?.words ?? {})) if (!CALL_WORD.test(w)) errors.push(`${where}: family.words.${k} is ${JSON.stringify(w)}, not a call word from docs/glossary.md`);
  for (const f of CELL_FIELDS) if (!x?.fields?.[f]?.file || !x.fields[f].path) errors.push(`${where}: fields.${f} needs file and path`);
  if (!Array.isArray(x?.cells) || x.cells.length === 0) errors.push(`${where}: cells must be a non-empty list`);
  for (const c of Array.isArray(x?.cells) ? x.cells : []) for (const k of ['id', 'harness', 'version', 'model'] as const) if (!c || typeof c !== 'object' || typeof c[k] !== 'string' || !c[k]) errors.push(`${where}: cell ${c?.id ?? '?'} needs ${k}`);
  for (const c of Array.isArray(x?.cells) ? x.cells : []) if (c?.first_published !== undefined) for (const k of ['pass_rate', 'usd_per_solved'] as const) if (!c.first_published?.[k]?.file || !c.first_published[k].path) errors.push(`${where}: cell ${c.id}: first_published.${k} needs file and path`);
  if (!Array.isArray(x?.caveats) || !Array.isArray(x?.disclosures)) errors.push(`${where}: caveats and disclosures must be lists`);
  if (errors.length) throw new Error(errors.join('\n'));
  return x;
}

// Reports index: one row per run folder under docs/benchmarks, rendered into docs/reports-index.md. Rows hold no numbers.
export const VERDICT_WORDS = ['KEEP', 'FIX-METHOD', 'CUT-CANDIDATE'] as const;

export const REPORT_STANDARDS = ['r170', 'r170-pending', 'legacy', 'prereg-only'] as const;
export type ReportStandardTier = (typeof REPORT_STANDARDS)[number];

export interface ReportRow {
  folder: string;
  report: string | null;
  /** Optional follow-up or companion Markdown reports in the same run folder. */
  also?: string[];
  question: string;
  grade: 'frontier' | 'method' | 'appendix';
  status: string;
  claim_check: string | null;
  superseded_by: string | null;
  verdict: (typeof VERDICT_WORDS)[number] | null;
  verdict_quote: string | null;
  next_time?: string;
  note?: string;
  /** A file in the run folder with the commands to recheck the run from its published trial bundle, for a report whose bytes are pinned. */
  reproduce?: string;
  /** Latest commit date (YYYY-MM-DD) on garrytan/g-harness-evals main. */
  date?: string;
  /** Full 40-char git commit SHA on garrytan/g-harness-evals main for a versioned permalink. */
  permalink_commit?: string;
  /** Public PR number on garrytan/g-harness-evals (e.g. "#84") for post-cutover merges. */
  public_pr?: string | null;
  /** Report Standard compliance tier: r170, r170-pending (awaiting independent Section 8 check), legacy, or prereg-only. */
  report_standard?: ReportStandardTier;
  /** Available replication tiers (e.g. "offline / live / private", "offline / live", "prereg-only"). */
  replication_tier?: string;
}

export interface FindingRow {
  path: string;
  title: string;
  kind: 'topic-finding' | 'topic-addendum' | 'claim-file' | 'appendix-claim';
  date: string;
  permalink_commit: string;
  public_pr?: string | null;
  wave: string;
}

const FINDING_PATH_RE = /^findings\/[a-zA-Z0-9][a-zA-Z0-9._/-]*\.md$/;
const HAS_NEWLINE_RE = /[\r\n]/;

export function validateFindings(doc: unknown, where: string): FindingRow[] {
  const d = doc as { findings?: FindingRow[] };
  if (d?.findings === undefined) return [];
  if (!Array.isArray(d.findings)) throw new Error(`${where}: findings must be a list`);
  const errors: string[] = numbersIn(d.findings, `${where}.findings`).map((p) => `${p}: the reports index holds no numbers`);
  for (const f of d.findings) {
    if (typeof f?.path !== 'string' || !FINDING_PATH_RE.test(f.path) || f.path.includes('..') || f.path.includes('//')) errors.push(`${where}: finding ${f?.path ?? '?'} must be a Markdown path under findings/`);
    if (typeof f?.title !== 'string' || !f.title.trim() || HAS_NEWLINE_RE.test(f.title)) errors.push(`${where}: finding ${f?.path ?? '?'} needs single-line title`);
    if (!['topic-finding', 'topic-addendum', 'claim-file', 'appendix-claim'].includes(f?.kind)) errors.push(`${where}: finding ${f?.path ?? '?'} has invalid kind`);
    if (typeof f?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(f.date)) errors.push(`${where}: finding ${f?.path ?? '?'} needs YYYY-MM-DD date`);
    if (typeof f?.permalink_commit !== 'string' || !/^[0-9a-f]{40}$/.test(f.permalink_commit)) errors.push(`${where}: finding ${f?.path ?? '?'} needs 40-char hex permalink_commit`);
    if (f?.public_pr !== undefined && f.public_pr !== null && (typeof f.public_pr !== 'string' || !/^#\d+$/.test(f.public_pr))) errors.push(`${where}: finding ${f?.path ?? '?'} public_pr must be "#N" or null`);
    if (typeof f?.wave !== 'string' || !f.wave.trim() || HAS_NEWLINE_RE.test(f.wave)) errors.push(`${where}: finding ${f?.path ?? '?'} needs single-line wave`);
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return d.findings;
}

export function validateReports(doc: unknown, where: string): ReportRow[] {
  const errors: string[] = numbersIn(doc, where).map((p) => `${p}: the reports index holds no numbers`);
  const d = doc as { schema?: string; reports?: ReportRow[] };
  if (d?.schema !== 'harness-evals/reports-index@1') errors.push(`${where}: schema must be harness-evals/reports-index@1`);
  if (!Array.isArray(d?.reports)) errors.push(`${where}: reports must be a list`);
  for (const r of d?.reports ?? []) {
    for (const k of ['folder', 'question', 'status'] as const) if (typeof r[k] !== 'string' || !r[k]) errors.push(`${where}: ${r.folder ?? '?'} needs ${k}`);
    if (!['frontier', 'method', 'appendix'].includes(r.grade)) errors.push(`${where}: ${r.folder}: grade must be frontier, method or appendix`);
    if (r.verdict !== null && !VERDICT_WORDS.includes(r.verdict)) errors.push(`${where}: ${r.folder}: verdict must be KEEP, FIX-METHOD, CUT-CANDIDATE or null`);
    if ((r.verdict === null) !== (r.verdict_quote === null)) errors.push(`${where}: ${r.folder}: a verdict needs its verdict_quote, and a quote needs its verdict`);
    if (r.verdict_quote !== null && !r.report) errors.push(`${where}: ${r.folder}: verdict_quote needs a report`);
    if (r.also !== undefined && (!Array.isArray(r.also) || r.also.some((f) => typeof f !== 'string' || f.includes('..') || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/.test(f)))) errors.push(`${where}: ${r.folder}: also must be a list of .md file names in the run folder`);
    if (r.reproduce !== undefined && (typeof r.reproduce !== 'string' || !/^[a-z0-9-]+\.md$/.test(r.reproduce))) errors.push(`${where}: ${r.folder}: reproduce must be a .md file name in the run folder`);
    if (r.next_time !== undefined && (typeof r.next_time !== 'string' || !/^[\w.-]+\.md(#[\w-]+)?$/.test(r.next_time))) errors.push(`${where}: ${r.folder}: next_time must name a Markdown file in the run folder, optionally with an anchor`);
    if (r.date !== undefined && (typeof r.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.date))) errors.push(`${where}: ${r.folder}: date must be YYYY-MM-DD`);
    if (r.permalink_commit !== undefined && (typeof r.permalink_commit !== 'string' || !/^[0-9a-f]{40}$/.test(r.permalink_commit))) errors.push(`${where}: ${r.folder}: permalink_commit must be a 40-char hex SHA`);
    if (r.public_pr !== undefined && r.public_pr !== null && (typeof r.public_pr !== 'string' || !/^#\d+$/.test(r.public_pr))) errors.push(`${where}: ${r.folder}: public_pr must be "#N" or null`);
    if (r.report_standard !== undefined && !REPORT_STANDARDS.includes(r.report_standard)) errors.push(`${where}: ${r.folder}: report_standard must be r170, r170-pending, legacy or prereg-only`);
    if (r.replication_tier !== undefined && (typeof r.replication_tier !== 'string' || !r.replication_tier)) errors.push(`${where}: ${r.folder}: replication_tier must be a non-empty string`);
  }
  try { validateFindings(doc, where); } catch (e) { errors.push((e as Error).message); }
  if (errors.length) throw new Error(errors.join('\n'));
  return d.reports!;
}
