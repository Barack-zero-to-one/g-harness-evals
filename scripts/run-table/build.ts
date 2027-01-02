#!/usr/bin/env bun
/**
 * Builds the one-download table of every published run: runs.csv, runs.parquet, studies.csv, prices.csv and the zip a
 * GitHub release carries. It reads committed files only, calls no model and needs no key.
 *
 *   bun scripts/run-table/build.ts --out dist/run-table   write the files and the zip
 *   bun scripts/run-table/build.ts --check                read everything, compare with the published numbers, write nothing
 *
 * scripts/run-table/studies.json says, for each study, which record files its report counts, how the report scores a
 * run that ran out of time, which published numbers the rows must reproduce and which corrections apply. A study with
 * results/merged/trials.jsonl or results/trials.jsonl in the standard format needs no entry. docs/all-runs.md explains
 * every column.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { crc32, deflateRawSync } from 'node:zlib';
import { Glob } from 'bun';
import { parquetWriteBuffer } from 'hyparquet-writer';

type Json = any;
type Status = 'counted' | 'pilot' | 'replaced' | 'not_counted';
type Where = Record<string, string | string[]>;

/** Where a published file states each figure. A path is `a|b|0|c`; `$key` is the name of the entry itself. */
interface Figures {
  file: string;
  where?: Where;
  rows?: string;
  scored?: string;
  solved?: string;
  cost?: string;
  pass_rate?: string;
  cost_per_run?: string;
  cost_per_solve?: string;
  cost_column?: 'cost_usd' | 'cost_recorded_usd';
  digits?: number;
}
/** One published entry per setup: `keys` maps a column of the table to the path of its value in the entry. */
interface ListCheck extends Figures {
  at: string;
  keys: Record<string, string>;
  suffix?: string;
  only?: string;
  plus_cost?: string[];
  cost_differs?: Record<string, string>;
}
/** Runs a report fails whatever their grade says: a list of trial ids in a published file, or the lines of a .jsonl where `when` is true. */
interface FailList { file: string; ids: string; when?: string; rule: string }
/** A figure a report states in a sentence or a table: `text` must still be in the file. */
interface Said { file: string; text: string; where: Where; rows?: number; scored?: number; solved?: number }
interface Warning { where?: Where; text: string; url: string }
/** Runs whose status or attempt number is not in the record itself but in the report. */
interface Change { where: Where; set: { status?: Status; attempt?: number }; why: string }
interface Study {
  note?: string;
  counted?: string[];
  pilot?: string[];
  not_counted?: string[];
  all?: Status;
  timeouts?: 'fail' | 'grade';
  answer_keys?: string[];
  fails?: FailList[];
  scored_anyway?: Where;
  stage_status?: Record<string, Status>;
  layout?: string;
  harness?: string;
  cells?: ListCheck[];
  numbers?: Figures[];
  said?: Said[];
  /** Batches that share setup names but differ in something else: a file pattern, and the label that goes before the setup. */
  batches?: Record<string, string>;
  ignore?: string[];
  warnings?: Warning[];
  changes?: Change[];
  no_rows?: string;
}

export interface Run {
  run_id: string;
  study: string;
  started_at: string;
  task: string;
  attempt: number | '';
  model: string;
  model_recorded: string;
  harness: string;
  setup: string;
  effort: string;
  status: Status;
  counted: 0 | 1;
  solved: 0 | 1 | '';
  solved_rule: string;
  result_recorded: string;
  ended: string;
  stop_reason: string;
  cost_usd: number | '';
  cost_recorded_usd: number | '';
  cost_held_usd: number | '';
  input_tokens: number | '';
  output_tokens: number | '';
  cache_read_tokens: number | '';
  cache_write_tokens: number | '';
  seconds: number | '';
  requests: number | '';
  copies: number;
  warning: string;
  warning_url: string;
  record_file: string;
  record_url: string;
}

export const RUN_COLUMNS: (keyof Run)[] = [
  'run_id', 'study', 'started_at', 'task', 'attempt', 'model', 'model_recorded', 'harness', 'setup', 'effort', 'status',
  'counted', 'solved', 'solved_rule', 'result_recorded', 'ended', 'stop_reason', 'cost_usd', 'cost_recorded_usd',
  'cost_held_usd', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'seconds', 'requests',
  'copies', 'warning', 'warning_url', 'record_file', 'record_url',
];
const NUMERIC = new Set<keyof Run>([
  'attempt', 'counted', 'solved', 'cost_usd', 'cost_recorded_usd', 'cost_held_usd', 'input_tokens', 'output_tokens',
  'cache_read_tokens', 'cache_write_tokens', 'seconds', 'requests', 'copies',
]);

const ROOT = join(import.meta.dir, '..', '..');
const BENCH = 'docs/benchmarks';
const TAG = 'all-runs-v1';
const REPO = 'https://github.com/garrytan/g-harness-evals';
const PROVIDERS = new Set(['anthropic', 'openai', 'google', 'xai', 'particle', 'openrouter']);
const NOT_SCORED = new Set(['model_error', 'infra_error', 'exam_fault', 'infra']);

const num = (v: Json): number | '' => (typeof v === 'number' && Number.isFinite(v) ? v : v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? '' : Number(v));
const round = (v: number, digits = 9): number => Number(v.toFixed(digits));
const readJson = (path: string): Json => JSON.parse(readFileSync(path, 'utf8'));
const at = (value: Json, path: string): Json => path.split('|').reduce((v, key) => (v === undefined || v === null ? undefined : v[key]), value);

/** Like `at`, with `*` for every element of an array. */
const every = (value: Json, path: string): Json[] => path.split('|').reduce<Json[]>((vs, key) => vs.flatMap((v) => (key === '*' ? v : v?.[key]) ?? []), [value]);

export function modelName(recorded: string): string {
  if (!recorded) return '';
  if (recorded.includes(':')) return recorded;
  const slash = recorded.indexOf('/');
  if (slash > 0 && PROVIDERS.has(recorded.slice(0, slash))) return `${recorded.slice(0, slash)}:${recorded.slice(slash + 1)}`;
  if (recorded.startsWith('claude-')) return `anthropic:${recorded}`;
  if (recorded.startsWith('gpt-')) return `openai:${recorded}`;
  if (recorded.startsWith('gemini-')) return `google:${recorded}`;
  return recorded;
}

/** What every layout hands over: the run as recorded, before the study's status and corrections are added. */
type Row = Pick<Run, 'task' | 'setup' | 'solved' | 'solved_rule' | 'result_recorded'> & Partial<Run> & { trial_id: string };

function usage(u: Json): Partial<Run> {
  if (!u) return {};
  const recorded = num(u.usd);
  const held = num(u.usd_reserved);
  return {
    cost_usd: recorded === '' ? '' : held === '' ? recorded : round(recorded - held),
    cost_recorded_usd: recorded === '' ? '' : round(recorded),
    cost_held_usd: held,
    input_tokens: num(u.input_tokens),
    output_tokens: num(u.output_tokens),
    cache_read_tokens: num(u.cached_tokens ?? u.cache_read_tokens),
    cache_write_tokens: num(u.cache_write_tokens),
    requests: num(u.requests),
  };
}
const flatCost = (v: Json): Partial<Run> => ({ cost_usd: num(v), cost_recorded_usd: num(v) });

/** The common result for the standard record: grade, how the run ended, and the study's rules for the edge cases. */
export function score(t: Json, study: Study, answerKeys: Set<string>, fails = new Map<string, string>()): Pick<Run, 'solved' | 'solved_rule'> {
  const failed = fails.get(t.trial_id);
  if (failed) return { solved: 0, solved_rule: t.grade === 'fail' && !NOT_SCORED.has(t.termination) ? 'as_graded' : failed };
  if (NOT_SCORED.has(t.termination) && !(study.scored_anyway && fits({ setup: t.cell, stop_reason: t.frontier?.infra_class }, study.scored_anyway))) return { solved: '', solved_rule: 'not_scored' };
  if (t.termination === 'harness_error' && !(t.install ?? t.skill_request ?? t.first_wow)) return { solved: 0, solved_rule: 'harness_error_fails' };
  if (t.grade !== 'pass' && t.grade !== 'fail') return { solved: '', solved_rule: 'no_pass_or_fail' };
  if (t.grade === 'pass' && answerKeys.has(t.trial_id)) return { solved: 0, solved_rule: 'answer_key_fails' };
  if (t.termination === 'timeout' && study.timeouts === 'fail') return { solved: 0, solved_rule: t.grade === 'pass' ? 'timeout_fails' : 'as_graded' };
  return { solved: t.grade === 'pass' ? 1 : 0, solved_rule: 'as_graded' };
}
const direct = (name: string, v: Json): Pick<Run, 'solved' | 'solved_rule' | 'result_recorded'> => {
  const known = v === 1 || v === 0 || v === true || v === false;
  return { solved: known ? (v ? 1 : 0) : '', solved_rule: known ? 'as_graded' : 'not_scored', result_recorded: known ? `${name}=${v}` : '' };
};
const attemptOf = (id: string): number | '' => {
  const m = id.match(/\/(?:r|a|rep)-?(\d+)$/);
  return m ? Number(m[1]) : '';
};

interface Context { study: Study; dir: string; answerKeys: Set<string>; fails: Map<string, string>; extra: Json; folder: string }
type Layout = { extra?: (dir: string) => Json; row: (t: Json, c: Context) => Row | null };

export const LAYOUTS: Record<string, Layout> = {
  standard: {
    row: (t, c) => {
      const f = t.frontier ?? {};
      const efforts = Object.values(f.efforts_requested ?? {}) as string[];
      return {
        trial_id: t.trial_id, started_at: t.started_at, task: t.task, setup: t.cell ?? t.arm, attempt: num(f.attempt ?? t.rep) || attemptOf(t.trial_id),
        model_recorded: t.model, harness: t.harness, effort: efforts.length === 1 ? efforts[0] : '',
        ...score(t, c.study, c.answerKeys, c.fails), result_recorded: t.install?.outcome ? `outcome=${t.install.outcome}` : t.grade ? `grade=${t.grade}` : '', ended: t.termination, stop_reason: f.infra_class ?? '',
        ...usage(t.usage), seconds: typeof t.wall_ms === 'number' ? round(t.wall_ms / 1000, 3) : '',
      };
    },
  },
  'mcp-at-scale': {
    row: (t) => ({
      trial_id: t.trial_id, started_at: t.started_at, task: t.request, setup: t.cell, attempt: num(t.rep), model_recorded: t.model,
      harness: t.harness, ...direct('reward', t.reward), ended: '', stop_reason: t.infra ? 'infra' : '', ...usage(t.usage), seconds: num(t.duration_s),
    }),
  },
  'rules-at-scale': {
    extra: (dir) => new Map(readJson(join(dir, 'results/analysis/analysis.json')).setups.map((s: Json) => [s.setup, s])),
    row: (t, c) => ({
      trial_id: `${t.setup}/${t.arm}/${t.task}/${t.rotation}`, task: t.task, setup: `${t.setup}/${t.arm}`, attempt: num(t.rotation) === '' ? '' : Number(t.rotation) + 1,
      model: modelName(c.extra.get(t.setup).model), model_recorded: (t.observed_models ?? []).join('; '), harness: c.extra.get(t.setup).harness, ...direct('solved', t.solved),
      stop_reason: t.infra ? 'infra' : '', ...flatCost(t.usd), input_tokens: num(t.input_tokens),
    }),
  },
  simplify: {
    row: (t) => {
      const u = usage(t.usage);
      return {
        trial_id: t.trial_id, started_at: t.infra.utc_started_at, task: t.task_id, setup: t.arm, attempt: num(t.attempt), model_recorded: t.model,
        ...direct('pass', t.reward?.pass ?? t.independently_verified_outcome?.pass), ended: t.termination, ...u,
        cost_usd: round(t.total_cost.usd_all_in - t.total_cost.usd_vm), cost_recorded_usd: num(t.total_cost.usd_all_in),
        input_tokens: u.input_tokens === '' ? '' : Number(u.input_tokens) + Number(u.cache_read_tokens) + Number(u.cache_write_tokens),
        seconds: typeof t.elapsed_time?.wall_ms === 'number' ? round(t.elapsed_time.wall_ms / 1000, 3) : '',
      };
    },
  },
  'gstack-delivery': {
    row: (t, c) => ({
      trial_id: t.trial_id, task: t.task, setup: `${t.kind}/${t.arm}`, attempt: num(t.rep), model_recorded: t.model, harness: t.harness,
      ...(t.kind === 'review' ? score(t, c.study, c.answerKeys) : { solved: '' as const, solved_rule: 'no_pass_or_fail' }),
      result_recorded: `grade=${t.grade}`, ended: t.termination, stop_reason: t.infra_class ?? '', ...flatCost(t.usd),
    }),
  },
  'investigate-gate': {
    row: (t) => ({
      trial_id: t.trial_id, started_at: t.started_at, task: t.task, setup: t.arm, attempt: num(t.rep), model_recorded: t.model,
      ...(t.counted ? direct('pass', t.pass) : { solved: '' as const, solved_rule: 'not_scored', result_recorded: `pass=${t.pass}` }),
      ended: t.termination, ...flatCost(t.usd), seconds: num(t.wall_s), requests: num(t.meter?.requests),
    }),
  },
  'execution-memory': {
    row: (t) => ({
      trial_id: t.trial_id, started_at: '', task: t.task_slot, setup: `${t.arm_id}/${t.checkpoint} cases`, attempt: num(t.rep), model_recorded: t.model_id,
      ...(t.infra_error ? { solved: '' as const, solved_rule: 'not_scored', result_recorded: `passed=${t.passed}` } : direct('passed', t.passed)),
      ended: t.timed_out ? 'timeout' : '', stop_reason: t.infra_error ? 'infra' : '', ...flatCost(t.cost_usd), input_tokens: num(t.tokens_in), output_tokens: num(t.tokens_out),
      cache_read_tokens: num(t.cache_read_tokens), cache_write_tokens: num(t.cache_write_tokens), seconds: typeof t.wall_time_ms === 'number' ? round(t.wall_time_ms / 1000, 3) : '',
    }),
  },
  'review-proven-bugs': {
    extra: (dir) => ({
      cells: new Map(readJson(join(dir, 'results/scored/cells.json')).map((s: Json) => [s.id, s])),
      reclassified: new Set(readJson(join(dir, 'results/analysis/analysis.json')).scope.reclassified),
    }),
    row: (t, c) => ({
      trial_id: `${t.cell}/${t.arm}/${t.pass}/${t.unit}`, task: t.unit, setup: `${t.cell}/${t.arm}`, attempt: num(t.pass), model: modelName(c.extra.cells.get(t.cell).model),
      ...(c.extra.reclassified.has(t.unit) ? { status: 'not_counted' as const } : {}), harness: c.extra.cells.get(t.cell).harness, solved: '', solved_rule: 'no_pass_or_fail', result_recorded: '', ended: t.status, ...flatCost(t.usd), seconds: num(t.wall_seconds),
    }),
  },
  'c2-standing-rules': {
    row: (t) => {
      const field = t.applied !== '' ? 'applied' : 'coding_passed';
      const value = t[field] === 'True' ? true : t[field] === 'False' ? false : null;
      return {
        trial_id: t.trial_id, task: t.item ? `${t.item_kind}-${t.item}` : t.trial_id.split('/')[2], setup: t.cell, attempt: attemptOf(t.trial_id), model_recorded: t.model, harness: t.harness,
        ...direct(field, value), ended: t.termination, ...flatCost(t.usd), seconds: num(t.wall_s),
      };
    },
  },
  'qm-s1-edition': {
    extra: (dir) => {
      const grades = (pattern: string) => new Map([...new Glob(pattern).scanSync({ cwd: dir })].flatMap((file) => readFileSync(join(dir, file), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((g): [string, Json] => [g.trial_id, g.success])));
      const main = grades('correction/regraded/AB/grades.jsonl');
      return {
        first: { main: grades('main/grades.jsonl'), forced: grades('forced/grades.jsonl'), headroom: new Map([...grades('headroom/review-grades.jsonl'), ...grades('headroom/shards/*/band-grades.jsonl')]) },
        corrected: { main, forced: main, headroom: grades('correction/regraded/A/headroom-grades.jsonl') },
      };
    },
    row: (t, c) => {
      const first = c.extra.first[c.folder]?.get(t.trial_id);
      const corrected = c.extra.corrected[c.folder]?.get(t.trial_id) ?? first;
      return {
        trial_id: t.trial_id, task: t.task_id, setup: t.arm, attempt: num(t.rep), model_recorded: t.model,
        ...direct('success', corrected), result_recorded: first === undefined ? '' : `success=${first}`, ...(first === undefined ? { solved_rule: 'no_pass_or_fail' } : first !== corrected ? { solved_rule: 'regraded' } : {}),
        ended: t.status, ...usage(t.usage), seconds: num(t.wall_s),
      };
    },
  },
  'qm-s1-probe': {
    row: (t) => ({
      trial_id: t.turn_id, started_at: t.started_at, task: `${t.skill}-request-${t.request}`, setup: t.arm, attempt: num(t.rep), model_recorded: t.model,
      solved: '', solved_rule: 'no_pass_or_fail', result_recorded: `open_matched=${t.counts.open_matched}`, ended: t.termination, ...usage(t.usage),
      seconds: typeof t.wall_ms === 'number' ? round(t.wall_ms / 1000, 3) : '',
    }),
  },
  'tool-discipline': {
    row: (t, c) => (String(t.termination).startsWith('not_run') ? null : {
      trial_id: t.trial_id, started_at: t.started_at, task: `t${t.task}`, setup: `${t.harness}-${t.arm}`, attempt: num(t.trial_index), model_recorded: t.model, harness: t.harness,
      ...score(t, c.study, c.answerKeys), result_recorded: `grade=${t.grade}`, ended: t.termination, ...flatCost(t.usd_spent),
      seconds: typeof t.wall_ms === 'number' ? round(t.wall_ms / 1000, 3) : '', requests: num(t.requests_forwarded),
    }),
  },
};

function parseCsv(text: string): Json[] {
  const [head, ...lines] = text.trim().split(/\r?\n/).map((line) => {
    const cells: string[] = [];
    for (const m of line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)) cells.push(m[1] !== undefined ? m[1].replaceAll('""', '"') : m[2]!);
    return cells;
  });
  return lines.map((cells) => Object.fromEntries(head!.map((name, i) => [name, cells[i] ?? ''])));
}
const matches = (path: string, patterns: string[] | undefined) => (patterns ?? []).some((p) => new Glob(p).match(path));
const fits = (run: Json, where: Where | undefined) => Object.entries(where ?? {}).every(([k, v]) => (Array.isArray(v) ? v : [v]).some((want) => (want.endsWith('*') ? String(run[k]).startsWith(want.slice(0, -1)) : String(run[k]) === want)));

export interface StudySummary { study: string; lines: number; files: number; copies: number; never_started: number; runs: Run[]; reported: Set<Run>; config: Study; checks: number; note: string }

export function studyFiles(dir: string, config: Study): { path: string; status: Status | null }[] {
  const found = new Set([...new Glob('**/*trials.jsonl').scanSync({ cwd: dir })].map((path) => path.replace(/\\/g, '/')).filter((path) => !matches(path, config.ignore)));
  for (const pattern of [...(config.counted ?? []), ...(config.pilot ?? []), ...(config.not_counted ?? [])]) for (const path of new Glob(pattern).scanSync({ cwd: dir })) found.add(path.replace(/\\/g, '/'));
  const counted = config.counted ?? [['results/merged/trials.jsonl', 'results/trials.jsonl'].find((p) => found.has(p)) ?? '**/trials.jsonl'];
  const order: Record<string, number> = { counted: 0, pilot: 1, not_counted: 2, null: 3 };
  return [...found].map((path) => ({
    path,
    status: matches(path, counted) ? 'counted' as const : matches(path, config.pilot) ? 'pilot' as const : matches(path, config.not_counted) ? 'not_counted' as const : /smoke|pilot/.test(path) ? (config.all === 'pilot' ? 'not_counted' as const : 'pilot' as const) : null,
  })).sort((a, b) => order[String(a.status)]! - order[String(b.status)]! || (a.path < b.path ? -1 : 1));
}

export function readStudy(root: string, study: string, config: Study): StudySummary {
  const dir = join(root, BENCH, study);
  const layout = LAYOUTS[config.layout ?? 'standard'];
  if (!layout) throw new Error(`${study}: no layout named ${config.layout}`);
  const keyFiles = config.answer_keys ?? (existsSync(join(dir, 'results/lookup-fails.json')) ? ['results/lookup-fails.json'] : []);
  const answerKeys = new Set<string>(keyFiles.flatMap((p) => { const v = readJson(join(dir, p)); return Array.isArray(v) ? v : v.trial_ids; }));
  const fails = new Map<string, string>();
  for (const list of config.fails ?? []) {
    const text = readFileSync(join(dir, list.file), 'utf8');
    const ids: string[] = list.when ? text.trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l[list.when!] === true).map((l) => l[list.ids]) : every(JSON.parse(text), list.ids);
    for (const id of ids) fails.set(id, list.rule);
  }
  const files = studyFiles(dir, config);
  const context: Context = { study: config, dir, answerKeys, fails, extra: files.length ? layout.extra?.(dir) : undefined, folder: '' };
  const summary: StudySummary = { study, lines: 0, files: files.length, copies: 0, never_started: 0, runs: [], reported: new Set(), config, checks: 0, note: config.no_rows ?? '' };
  const byRun = new Map<string, Run>();
  const countedIds = new Set<string>();
  for (const file of files) {
    const text = readFileSync(join(dir, file.path), 'utf8');
    const records: [Json, number][] = file.path.endsWith('.csv') ? parseCsv(text).map((r, i) => [r, i + 2]) : text.split('\n').flatMap((l, i): [Json, number][] => (l.trim() ? [[JSON.parse(l), i + 1]] : []));
    if (!config.layout && records[0] && !('trial_id' in records[0][0] && 'termination' in records[0][0])) {
      summary.files--;
      summary.note ||= `${file.path} is in a format the builder does not read yet`;
      continue;
    }
    summary.lines += records.length;
    context.folder = file.path.split('/')[0]!;
    const batch = Object.entries(config.batches ?? {}).find(([pattern]) => matches(file.path, [pattern]))?.[1];
    for (const [record, line] of records) {
      const row = layout.row(record, context);
      if (!row) { summary.never_started++; continue; }
      const key = `${row.trial_id}@${row.started_at || row.seconds}`;
      const seen = byRun.get(key);
      if (seen) { seen.copies++; summary.copies++; continue; }
      const status: Status = file.status === 'counted' ? config.stage_status?.[`${record.cell}/${record.frontier?.stage}`] ?? config.stage_status?.[record.frontier?.stage] ?? config.all ?? 'counted' : file.status ?? (countedIds.has(row.trial_id) ? 'replaced' : 'not_counted');
      if (file.status === 'counted') countedIds.add(row.trial_id);
      const { trial_id, ...rest } = row;
      const run: Run = {
        run_id: `${study}:${trial_id}`, study, started_at: '', attempt: '', model: modelName(row.model_recorded ?? ''), model_recorded: '', harness: config.harness ?? '', effort: '',
        status, counted: 0, ended: '', stop_reason: '', cost_usd: '', cost_recorded_usd: '', cost_held_usd: '', input_tokens: '', output_tokens: '',
        cache_read_tokens: '', cache_write_tokens: '', seconds: '', requests: '', copies: 1, warning: '', warning_url: '', ...rest,
        record_file: file.path,
        record_url: `${REPO}/blob/${TAG}/${BENCH}/${encodeURI(study)}/${encodeURI(file.path)}#L${line}`,
      };
      if (batch) run.setup = `${batch}/${run.setup}`;
      if (run.harness === 'laneb-claude-code') run.harness = 'claude-code';
      if (run.harness === 'dsh') run.harness = 'deepseek-harness';
      for (const change of config.changes ?? []) if (fits(run, change.where)) Object.assign(run, change.set);
      run.counted = run.status === 'counted' ? 1 : 0;
      for (const key of RUN_COLUMNS) if (run[key] === undefined || run[key] === null) (run as Json)[key] = '';
      const warnings = (config.warnings ?? []).filter((w) => fits(run, w.where));
      run.warning = warnings.map((w) => w.text).join(' | ');
      run.warning_url = [...new Set(warnings.map((w) => (w.url.startsWith('http') ? w.url : `${REPO}/blob/${TAG}/${w.url}`)))].join(' ');
      byRun.set(key, run);
      if (file.status === 'counted' && (run.counted || config.all)) summary.reported.add(run);
    }
  }
  const ids = new Map<string, number>();
  for (const run of byRun.values()) {
    const n = (ids.get(run.run_id) ?? 0) + 1;
    ids.set(run.run_id, n);
    if (n > 1) run.run_id += `#${n}`;
    summary.runs.push(run);
  }
  return summary;
}

/** A study that carries an earlier study's records as its comparison rows adds a copy, not a run. */
function foldAcrossStudies(studies: StudySummary[]): void {
  const key = (r: Run) => `${r.run_id.slice(r.study.length + 1).replace(/#\d+$/, '')}@${r.started_at}`;
  const counted = new Map(studies.flatMap((s) => s.runs.filter((r) => r.counted && r.started_at).map((r): [string, Run] => [key(r), r])));
  for (const s of studies) {
    s.runs = s.runs.filter((r) => {
      const original = r.counted ? undefined : counted.get(key(r));
      if (!original || original === r) return true;
      original.copies += r.copies;
      s.copies += 1;
      return false;
    });
  }
}

/** Compares the rows with the numbers the study published, and returns every difference in words. */
export function checkStudy(root: string, s: StudySummary): string[] {
  const dir = join(root, BENCH, s.study);
  const problems: string[] = [];
  const compare = (label: string, runs: Run[], published: Json, f: Figures, skipCost = false) => {
    const solved = runs.filter((r) => r.solved === 1).length;
    const cost = runs.reduce((sum, r) => sum + Number(r[f.cost_column ?? 'cost_usd'] || 0), 0);
    const mine = { rows: runs.length, scored: runs.filter((r) => r.solved !== '').length, solved, cost, pass_rate: solved / runs.filter((r) => r.solved !== '').length, cost_per_run: cost / runs.length, cost_per_solve: cost / solved };
    for (const name of Object.keys(mine) as (keyof typeof mine)[]) {
      if (!f[name] || (skipCost && name.startsWith('cost'))) continue;
      const theirs = at(published, f[name]!);
      s.checks++;
      const slack = name.startsWith('cost') || name === 'pass_rate' ? 0.51 * 10 ** -(f.digits ?? 6) + 1e-9 : 0;
      if (typeof theirs !== 'number') problems.push(`${s.study} ${label}: nothing published at ${f[name]}`);
      else if (!(Math.abs(theirs - mine[name]) <= slack)) problems.push(`${s.study} ${label}: ${name} is ${round(mine[name], 6)}, published ${theirs}`);
    }
  };
  if (s.lines !== s.runs.length + s.copies + s.never_started) problems.push(`${s.study}: ${s.lines} lines, but ${s.runs.length} runs, ${s.copies} copies and ${s.never_started} never started`);
  const main = s.runs.filter((r) => s.reported.has(r));
  const lists: ListCheck[] = s.config.cells ?? (() => {
    const counted = studyFiles(dir, s.config).find((f) => f.status === 'counted');
    const file = counted && join(dirname(counted.path), 'summary.json');
    return file && existsSync(join(dir, file)) ? [{ file, at: 'cells', keys: { setup: '$key' }, scored: 'n', solved: 'passes', cost: 'usd_total', cost_column: 'cost_recorded_usd' as const }] : [];
  })();
  for (const list of lists) {
    const cells = at(readJson(join(dir, list.file)), list.at);
    for (const [key, cell] of Object.entries(cells) as [string, Json][]) {
      const where = Object.fromEntries(Object.entries(list.keys).map(([column, path]) => [column, `${path === '$key' ? key : at(cell, path)}${column === 'setup' ? list.suffix ?? '' : ''}`]));
      if (list.only && !fits(where, { setup: list.only })) continue;
      if (list.plus_cost) cell.adjusted_cost = list.plus_cost.reduce((v, path) => v - (at(cell, path) ?? 0), at(cell, list.cost!));
      compare(Object.values(where).join(' '), main.filter((r) => fits(r, where) && fits(r, list.where)), cell, list.plus_cost ? { ...list, cost: 'adjusted_cost' } : list, where.setup! in (list.cost_differs ?? {}));
    }
  }
  for (const n of s.config.numbers ?? []) compare(JSON.stringify(n.where), main.filter((r) => fits(r, n.where)), readJson(join(dir, n.file)), n);
  for (const { file, text, where, ...figures } of s.config.said ?? []) {
    if (!readFileSync(join(dir, file), 'utf8').includes(text)) problems.push(`${s.study}: ${file} no longer says "${text}"`);
    compare(JSON.stringify(where), main.filter((r) => fits(r, where)), figures, { file, ...Object.fromEntries(Object.keys(figures).map((k) => [k, k])) });
  }
  return problems;
}

export function build(root = ROOT) {
  const configs: Record<string, Study> = readJson(join(root, 'scripts/run-table/studies.json')).studies;
  const reports = new Map<string, Json>(readJson(join(root, 'docs/scoreboard/reports.json')).reports.map((r: Json) => [r.folder, r]));
  const folders = [...new Glob('*/').scanSync({ cwd: join(root, BENCH), onlyFiles: false })].filter((d) => /^\d{4}-/.test(d)).map((d) => d.replace(/\/$/, '')).sort();
  const studies = folders.map((f) => readStudy(root, f, configs[f] ?? {}));
  foldAcrossStudies(studies);
  for (const name of Object.keys(configs)) if (!folders.includes(name)) throw new Error(`studies.json names ${name}, which is not in ${BENCH}`);
  return { studies, reports, runs: studies.flatMap((s) => s.runs), problems: studies.flatMap((s) => checkStudy(root, s)) };
}

type Cell = string | number;
interface Table { columns: string[]; rows: Record<string, Cell>[]; numeric: Set<string> }

const blob = (path: string) => `${REPO}/blob/${TAG}/${encodeURI(path)}`;
const listed = (values: string[]) => [...new Set(values)].filter(Boolean).sort().join('; ');
const total = (runs: Run[], pick: (r: Run) => number) => runs.reduce((sum, r) => sum + pick(r), 0);

function studyTable(root: string, studies: StudySummary[], reports: Map<string, Json>): Table {
  const rows = studies.map((s) => {
    const dir = join(root, BENCH, s.study);
    const entry = reports.get(s.study);
    const report = [entry?.report, 'report.md', 'results/README.md', 'README.md', 'PREREGISTRATION.md'].find((p) => p && existsSync(join(dir, p))) ?? 'prereg.json';
    const heading = report.endsWith('.md') ? readFileSync(join(dir, report), 'utf8').match(/^# (.+)$/m)?.[1] ?? '' : '';
    const counted = s.runs.filter((r) => r.counted);
    const days = counted.map((r) => r.started_at.slice(0, 10)).filter(Boolean).sort();
    const priced = counted.filter((r) => r.cost_usd !== '');
    return {
      study: s.study,
      first_run: days[0] ?? '',
      last_run: days.at(-1) ?? '',
      question: entry?.question ?? heading.replace(/ \([a-z0-9-]+\)/, '').replace(/: (report|results)$/, ''),
      report_url: existsSync(join(dir, report)) ? blob(`${BENCH}/${s.study}/${report}`) : `${REPO}/tree/${TAG}/${BENCH}/${s.study}`,
      superseded_by: entry?.superseded_by ?? '',
      models: listed(counted.map((r) => r.model)),
      harnesses: listed(counted.map((r) => r.harness)),
      setups: new Set(counted.map((r) => r.setup)).size,
      tasks: new Set(counted.map((r) => r.task)).size,
      runs_counted: counted.length,
      runs_solved: counted.filter((r) => r.solved === 1).length,
      runs_failed: counted.filter((r) => r.solved === 0).length,
      runs_without_result: counted.filter((r) => r.solved === '').length,
      runs_pilot: s.runs.filter((r) => r.status === 'pilot').length,
      runs_replaced: s.runs.filter((r) => r.status === 'replaced').length,
      runs_not_counted: s.runs.filter((r) => r.status === 'not_counted').length,
      runs_with_warning: counted.filter((r) => r.warning).length,
      cost_usd: priced.length ? round(total(priced, (r) => Number(r.cost_usd)), 6) : '',
      late_pass_counts_as: counted.some((r) => r.ended === 'timeout') ? (s.config.timeouts === 'fail' ? 'fail' : 'pass') : '',
      published_figures_checked: s.checks,
      note: s.config.note ?? s.note,
    };
  });
  const columns = Object.keys(rows[0]!);
  return { columns, rows, numeric: new Set(columns.filter((c) => /^(setups|tasks|runs_|cost_usd|published)/.test(c))) };
}

function priceTable(root: string): Table {
  const dir = 'runner/pricing';
  const files = [...new Glob('prices-*.json').scanSync({ cwd: join(root, dir) })].sort();
  const rows = files.flatMap((file) => {
    const list = readJson(join(root, dir, file));
    if (list.unit !== 'USD per 1,000,000 tokens') throw new Error(`${file}: the unit is ${list.unit}`);
    return list.rows.map((r: Json) => ({
      price_list: list.date, model: modelName(`${r.provider}:${r.model}`), input: num(r.input), output: num(r.output), cache_read: num(r.cache_read), cache_write: num(r.cache_write),
      long_prompt_over_tokens: num(r.long_prompt?.threshold_tokens), long_prompt_input: num(r.long_prompt?.input), long_prompt_output: num(r.long_prompt?.output),
      long_prompt_cache_read: num(r.long_prompt?.cache_read), long_prompt_cache_write: num(r.long_prompt?.cache_write),
      changes_on: r.rate_change?.from ?? '', changes_to_input: num(r.rate_change?.input), changes_to_output: num(r.rate_change?.output),
      changes_to_cache_read: num(r.rate_change?.cache_read), changes_to_cache_write: num(r.rate_change?.cache_write),
      source_url: r.source_url ?? '', source_date: r.source_date ?? '', record_url: blob(`${dir}/${file}`),
    }));
  });
  const columns = Object.keys(rows[0]);
  return { columns, rows, numeric: new Set(columns.filter((c) => !/_url$|_date$|^price_list$|^model$|^changes_on$/.test(c))) };
}

function csv({ columns, rows }: Table): string {
  const cell = (v: Cell) => (/[",\r\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v));
  return `${[columns, ...rows.map((r) => columns.map((c) => r[c]!))].map((line) => line.map(cell).join(',')).join('\n')}\n`;
}

function parquet({ columns, rows, numeric }: Table): Uint8Array {
  return new Uint8Array(parquetWriteBuffer({
    columnData: columns.map((name) => {
      const data = rows.map((r) => (r[name] === '' ? null : r[name]!));
      return { name, data, type: !numeric.has(name) ? 'STRING' as const : data.every((v) => v === null || (Number.isInteger(v) && Math.abs(Number(v)) < 2 ** 31)) ? 'INT32' as const : 'DOUBLE' as const, nullable: true };
    }),
  }));
}

/** A zip with a fixed date on every file, so the same records always give the same bytes. */
export function zip(files: [string, Uint8Array][]): Uint8Array {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const packed = deflateRawSync(data, { level: 9 });
    const path = Buffer.from(name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt16LE(((2026 - 1980) << 9) | (1 << 5) | 1, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE((0o100644 << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), common, path, packed);
    directory.push(Buffer.from('PK\x01\x02', 'latin1'), Buffer.from([20, 3]), common, tail, path);
    offset += 30 + path.length + packed.length;
  }
  const size = directory.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4);
  end.writeUInt16LE(files.length, 6);
  end.writeUInt32LE(size, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...parts, ...directory, Buffer.from('PK\x05\x06', 'latin1'), end]);
}

/** The guide's links are relative to docs/; in the download they have to point at the repository. */
function guide(root: string): string {
  return readFileSync(join(root, 'docs/all-runs.md'), 'utf8').replace(/\]\((?!https?:|#)([^)]+)\)/g, (_, path: string) => `](${REPO}/blob/${TAG}/${join('docs', path)})`);
}

export function release(root = ROOT): { files: [string, Uint8Array][]; built: ReturnType<typeof build> } {
  const built = build(root);
  const runs: Table = { columns: RUN_COLUMNS, rows: built.runs as Json[], numeric: NUMERIC };
  const text = (value: string) => new TextEncoder().encode(value);
  const files: [string, Uint8Array][] = [
    ['README.md', text(guide(root))],
    ['runs.csv', text(csv(runs))],
    ['runs.parquet', parquet(runs)],
    ['studies.csv', text(csv(studyTable(root, built.studies, built.reports)))],
    ['prices.csv', text(csv(priceTable(root)))],
    ['example.py', readFileSync(join(import.meta.dir, 'example.py'))],
    ['LICENSE', readFileSync(join(root, 'LICENSE'))],
  ];
  files.push(['SHA256SUMS', text(files.map(([name, data]) => `${createHash('sha256').update(data).digest('hex')}  ${name}\n`).join(''))]);
  return { files, built };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, check: { type: 'boolean' }, verbose: { type: 'boolean', short: 'v' } } });
  if (!values.out && !values.check) {
    console.error('usage: bun scripts/run-table/build.ts --out <dir> | --check [-v]');
    process.exit(2);
  }
  const { files, built } = release();
  const sum = (pick: (s: StudySummary) => number) => built.studies.reduce((n, s) => n + pick(s), 0);
  if (values.verbose) for (const s of built.studies) console.log(`${s.study}: ${s.lines} lines, ${s.runs.length} runs, ${s.runs.filter((r) => r.counted).length} counted, ${s.copies} copies, ${s.never_started} never started, ${s.checks} published figures compared`);
  console.log(`${sum((s) => s.lines)} record lines in ${sum((s) => s.files)} files: ${built.runs.length} runs (${built.runs.filter((r) => r.counted).length} counted), ${sum((s) => s.copies)} further copies of the same runs, ${sum((s) => s.never_started)} that never started`);
  for (const problem of built.problems) console.error(`problem: ${problem}`);
  if (built.problems.length) process.exit(1);
  console.log(`all ${sum((s) => s.checks)} published figures compared match`);
  if (values.out) {
    const name = `g-harness-evals-${TAG}`;
    mkdirSync(join(values.out, name), { recursive: true });
    for (const [file, data] of files) writeFileSync(join(values.out, name, file), data);
    writeFileSync(join(values.out, `${name}.zip`), zip(files.map(([file, data]) => [`${name}/${file}`, data])));
    console.log(`wrote ${join(values.out, `${name}.zip`)}`);
  }
}
