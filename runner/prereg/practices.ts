/**
 * The eval-loop practices every new preregistration states, and the two lines a new run's results carry.
 *
 * The org's eval-loop practices page lists twelve habits; CI enforces the plan gates in `runner/prereg/practices.ts`
 * and the results lines once `report.md` exists. A preregistration registered in `docs/benchmarks/preregistrations.json`
 * or `preregistrations.d/` is read as Markdown text by these headings and fields (docs/methodology.md item 16):
 *
 * - `## Eval loop` declares `- Size:` (`counted run` or `quick look`), `- Paid budget: $<n>` (model calls through
 *   the metering proxy) and `- Model judge:` (`none`, or the judge model).
 * - A quick look (R112) is at most $100 paid and carries the three-line plan as `- Question:`, `- Decision:` and
 *   `- Stop rule:` fields in the same section. Nothing else is required of it.
 * - A counted run needs `## What the result changes` with at least two outcome bullets (R97); `## Pilot` with a table
 *   of `Arm`, `Arm budget` and `Pilot cap` (each cap above $0 and at most a tenth of its arm's budget, the arm budgets
 *   adding up to no more than the paid budget) and the fields `- Part under test ran:`, `- Tasks can be supplied:` and,
 *   with a model judge, `- Judge passes R78:` (R111); with a model judge, `## Judge check` with a table of `Arm`,
 *   `Labelled outputs` and `Kappa bar` that has one row for each pilot arm and no other, at least 40 labelled outputs in all
 *   (100 for a plan frozen on or after 2026-11-22) and a bar of at least 0.6 (R78); above $500 paid, `## Interim look`
 *   with `- Look at: <n> of <N> units` at half the units and `- Stop bounds:` (R113); and, for a plan frozen on or
 *   after 2026-11-23 (`COST_PROJECTION_FROM`) above $500 paid, `## Cost projection` with `- Spend stop: $<n>`,
 *   `- Pilot-priced projection: $<n>` (no more than the stop) and `- Projection receipt:` naming the `scripts/plan-cost.ts`
 *   receipt committed in the plan folder, whose total and stop match and which leaves no cell unpriced
 *   (docs/cost-projection.md).
 * - For a plan frozen on or after 2026-12-02 (`STAGE0_FROM` / `JUDGE_PER_ARM_FROM` / `FAMILY_WEIGHTED_FROM`):
 *   - Counted runs require `## Stage 0` (R139) recording `< $25` spend, `>= 50%` unforced activation, `< 75%` baseline
 *     ceiling, and plain-arm false-positive marker rate `< 10%` or `>= 40 pp` treatment-minus-control lift (plus
 *     optional `stage0/1` receipt + SHA-256 verification).
 *   - Model-judge plans require `>= 20` labelled outputs per arm, or `>= 25` per declared model-family/judge pairing
 *     (across >= 2 pairings with >= 10 per arm), alongside `>= 100` total; family-weighted majority panel weighting
 *     (R138) across `>= 3` independent provider families excluding every judge's own family (both top-level and
 *     per-pairing judges) with dropped "can't tell" fraction `<= 15%` (or stricter plan cap); and, when sampling is
 *     stratified, IPW population kappa `>= 0.60` (or stricter plan bar) alongside raw sample kappa plus per-arm true
 *     FPR (`fp/(fp+tn)`) and FNR (`fn/(fn+tp)`) parity reporting (and committed `judge-check/1` receipt verification
 *     enforcing sample floors, declared thresholds, class-denominator parity, and judge-marginal-preserving rescores).
 *
 * A Markdown field reads `- Name: value` or `- **Name:** value`. An empty value, or one that still holds a template
 * placeholder such as `<n>`, counts as missing. HTML comments and fenced code blocks are ignored.
 *
 * Results, for a run folder whose every registered experiment is new: report.md, once it exists, carries
 * `- **Settled:** <the ship-or-kill call this result settled, or none>`, and the private repository's
 * spend-internal.md beside it carries `- **Paid spend:** $<n>` and `- **Meter spend:** $<n>`. The public export drops
 * spend-internal.md, so the public check (`spend: false`) reads only report.md.
 *
 * A registered experiment whose preregistration is not Markdown (a shard's prereg-harbor JSON) is covered by the
 * Markdown preregistration registered from the same folder, and fails when there is none.
 *
 * Experiments registered before this check landed are exempt by a grandfather list,
 * runner/prereg/practices-grandfathered.json, never by date: their preregistrations are frozen or counted. The list is
 * pinned by its sha256 below, so it can't grow to wave a new plan through.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ManifestEntry } from './prereg.ts';

export const GRANDFATHERED_PATH = 'runner/prereg/practices-grandfathered.json';
export const GRANDFATHERED_SHA256 = 'd796f85b3340a685e3ef68dcb3f96236f6abd2f6c6e16637a33e8a0adcacb3bb';

const QUICK_LOOK_MAX_USD = 100;
const INTERIM_LOOK_ABOVE_USD = 500;
const COST_PROJECTION_ABOVE_USD = 500;
/** Date the pilot-priced cost projection gate starts (UTC YYYY-MM-DD): plans frozen earlier are not asked for it. */
export const COST_PROJECTION_FROM = '2026-11-23';
/** Date R78's 100-output judge-check floor starts (UTC YYYY-MM-DD): plans frozen earlier keep the 40-output floor. */
export const JUDGE_100_FROM = '2026-11-22';
/** Date R139 Stage-0 mechanical smoke check starts (UTC YYYY-MM-DD); plans frozen earlier (including 2026-12-01) keep prior rules. */
export const STAGE0_FROM = '2026-12-02';
/** Date per-arm/per-pairing judge minimums and stratified IPW kappa + FP/FN parity start (UTC YYYY-MM-DD). */
export const JUDGE_PER_ARM_FROM = '2026-12-02';
/** Date R138 family-weighted majority panel weighting starts (UTC YYYY-MM-DD). */
export const FAMILY_WEIGHTED_FROM = '2026-12-02';
/** Date the sibling prereg-harbor*.json cap_usd <= Paid budget cross-check starts (UTC YYYY-MM-DD): plans frozen earlier keep prior rules. */
export const HARBOR_CAP_CROSSCHECK_FROM = '2026-12-08';

const MIN_LABELLED_BEFORE = 40;
const MIN_LABELLED = 100;
const MIN_LABELLED_PER_ARM = 20;
const MIN_LABELLED_PER_PAIRING = 25;
const MIN_LABELLED_PER_PAIRED_ARM = 10;
const MIN_KAPPA = 0.6;
const MAX_ARM_FP_FN_GAP = 0.2;
const MIN_PANEL_FAMILIES = 3;
const MAX_CANT_TELL_FRACTION = 0.15;
const STAGE0_MAX_SPEND_USD = 25;
const STAGE0_MIN_ACTIVATION = 0.5;
const STAGE0_MAX_BASELINE = 0.75;
const STAGE0_MAX_PLAIN_FP = 0.1;
const STAGE0_MIN_LIFT = 0.4;
const KAPPA_EPS = 1e-9;
const RATE_EPS = 1e-9;
const HEX64 = /^[0-9a-f]{64}$/i;

export const minLabelled = (frozen: string) => (frozen >= JUDGE_100_FROM ? MIN_LABELLED : MIN_LABELLED_BEFORE);
const todayUtc = (now = new Date()) => now.toISOString().slice(0, 10);

export interface PracticeProblem { id: string; file: string; problem: string }
export interface PracticesResult { grandfathered: number; checked: number; problems: PracticeProblem[] }

export interface StratifiedStratum {
  name: string;
  arm?: string;
  population_n: number;
  sample_n: number;
  confusion: Record<string, Record<string, number>>;
}

export interface ConfusionKappaResult {
  agreement: number;
  kappa: number;
  total_sample: number;
}

export interface IpwKappaResult {
  raw_agreement: number;
  raw_kappa: number;
  ipw_agreement: number;
  ipw_kappa: number;
  total_population: number;
  total_sample: number;
}

export interface PanelVote {
  family: string;
  model?: string;
  label: string;
}

export interface FamilyMajorityResult {
  label: string;
  weights: Record<string, number>;
  total_weight: number;
  tie: boolean;
}

export interface ArmFpFnMetrics {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  n?: number;
}

interface JudgeEvidenceBounds {
  stratified: boolean;
  hasPerArmIpwBars: boolean;
  expectedArms: readonly string[];
  plannedPerArm: ReadonlyMap<string, number>;
  plannedPerArmKappa: ReadonlyMap<string, number>;
  plannedPerArmIpwKappa: ReadonlyMap<string, number>;
  requiredTotal: number;
  requiredPerArmFloor: number;
  requiredRawKappa: number;
  requiredIpwKappa: number;
  maxCantTellFraction: number;
  declaredCantTellFraction?: number | null;
  maxFpFnGap: number;
  judgeModels: readonly string[];
  plannedPanelFamilies?: readonly string[];
  plannedPerArmPanelFamilies?: ReadonlyMap<string, readonly string[]>;
  plannedPerArmJudges?: ReadonlyMap<string, string>;
}

const ABSTENTION_LABEL_RE = /^(?:can['’]?t[-_\s]*tell|cannot[-_\s]*tell|abstain(?:ed|ing|s)?|dropped|undecided|undetermined|indeterminate|unsure|unclear|no[-_\s]*consensus|unlabelled|unlabeled|tie|n\/?a|unknown)$/i;
const isAbstentionLabel = (label: string): boolean => ABSTENTION_LABEL_RE.test(label.trim());

const normalizeEol = (text: string) => text.replace(/\r\n?/g, "\n");

/** Strip HTML comments and CommonMark fenced code blocks (closing fence at least as long as opening fence). */
function clean(text: string): string {
  const withoutComments = normalizeEol(text).replace(/<!--[\s\S]*?-->/g, "");
  const out: string[] = [];
  let inFence: { char: string; len: number } | null = null;
  for (const line of withoutComments.split("\n")) {
    if (!inFence) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
        inFence = { char: open[1]![0]!, len: open[1]!.length };
        continue;
      }
      out.push(line);
      continue;
    }
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close && close[1]![0] === inFence.char && close[1]!.length >= inFence.len) {
      inFence = null;
    }
  }
  return out.join("\n");
}

/** Level-2 sections by lowercased heading, each holding its lines up to the next level-2 heading. */
export function sections(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of clean(text).split('\n')) {
    const h = /^## +(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      current = [];
      out.set(h[1]!.toLowerCase(), current);
    } else current?.push(line);
  }
  return out;
}

const present = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && !/<[^>]*>/.test(value);
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isRate = (v: unknown): v is number => isFiniteNumber(v) && v >= 0 && v <= 1;

/** `- Name: value` and `- **Name:** value` list items, by lowercased name (curly apostrophes normalized); the first of a name wins. */
export function fields(lines: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of lines) {
    const m = /^\s*[-*] +(?:\*\*([^*]+?):\*\*|\*\*([^*]+?)\*\*:|([^:*|]+?):)\s*(.*)$/.exec(line);
    const name = (m?.[1] ?? m?.[2] ?? m?.[3])?.replace(/[\u2018\u2019]/g, "'").trim().toLowerCase();
    if (name && !out.has(name)) out.set(name, m![4]!.trim());
  }
  return out;
}

const bullets = (lines: string[]) => lines.filter(line => /^[-*] +\S/.test(line) && present(line.replace(/^[-*] +/, '')));

export function dollars(value: string | undefined): number | null {
  if (!present(value)) return null;
  const m = /\$\s*(\d[\d,]*(?:\.\d+)?)\s*([a-z]*)/i.exec(value);
  if (!m || /^(k|m|b|bn|thousand|million|billion)$/i.test(m[2]!)) return null;
  if (/-\s*$/.test(value.slice(0, m.index))) return null;
  return Number(m[1]!.replace(/,/g, ''));
}

const OBSERVED_BOUND_QUALIFIER = /(?:<=|>=|<|>|≤|≥|~|≈|-\s*$|\d\s*(?:[-–]|to)\s*$|\b(?:under|below|less\s+than|at\s+most|at\s+least|above|over|more\s+than|up\s+to|max(?:imum)?|min(?:imum)?|target|threshold|ceiling|floor|approx(?:imately)?|roughly|about|around)\b)/i;
const OBSERVED_SUFFIX_QUALIFIER = /^\s*(?:\+|or\s+(?:less|more|fewer|higher|lower|below|above|under|over)\b|(?:max(?:imum)?|min(?:imum)?|ceiling|floor)\b|[-–]\s*\d)/i;
const LOWER_BOUND_QUALIFIER = /(?:>=|>|≥|\b(?:at\s+least|above|over|more\s+than|min(?:imum)?|floor)\b)/i;
const LOWER_BOUND_SUFFIX = /^\s*(?:\+|or\s+(?:more|higher|above|over)\b|(?:min(?:imum)?|floor)\b)/i;

function stripParens(value: string): string {
  return value.replace(/\([^)]*\)/g, ' ');
}

function observedDollars(value: string | undefined): number | null {
  if (!present(value)) return null;
  const unparen = stripParens(value);
  const re = /\$\s*(\d[\d,]*(?:\.\d+)?)\s*([a-z]*)/gi;
  const matches = [...unparen.matchAll(re)];
  if (matches.length !== 1) return null;
  const m = matches[0]!;
  if (/^(k|m|b|bn|thousand|million|billion)$/i.test(m[2]!)) return null;
  const idx = m.index ?? 0;
  if (OBSERVED_BOUND_QUALIFIER.test(unparen.slice(0, idx))) return null;
  const after = unparen.slice(idx + m[0].length - m[2]!.length);
  if (OBSERVED_SUFFIX_QUALIFIER.test(after)) return null;
  return Number(m[1]!.replace(/,/g, ''));
}

/** Parse a single observed percentage (rejecting prefix/suffix bound qualifiers and multi-percentage fields). */
export function percent(value: string | undefined): number | null {
  if (!present(value)) return null;
  const re = /(-?(?:\d+(?:\.\d+)?|\.\d+))\s*%/g;
  const parseSingle = (text: string): number | null => {
    const matches = [...text.matchAll(re)];
    if (matches.length !== 1) return null;
    const m = matches[0]!;
    const idx = m.index ?? 0;
    if (OBSERVED_BOUND_QUALIFIER.test(text.slice(0, idx))) return null;
    if (OBSERVED_SUFFIX_QUALIFIER.test(text.slice(idx + m[0].length))) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
  };
  const unparen = stripParens(value);
  const outsideMatches = [...unparen.matchAll(re)];
  if (outsideMatches.length > 0) return parseSingle(unparen);
  const parenGroups = [...value.matchAll(/\(([^)]*)\)/g)].map(m => m[1]!).filter(g => /%/.test(g));
  if (parenGroups.length !== 1) return null;
  const beforeParen = value.slice(0, value.indexOf('('));
  if (OBSERVED_BOUND_QUALIFIER.test(beforeParen)) return null;
  return parseSingle(parenGroups[0]!);
}

/** Parse a declared upper-bound percentage cap (allowing "<= 15%" or "at most 15%", rejecting lower bounds like ">= 15%" or "15%+"). */
function capPercent(value: string | undefined): number | null {
  if (!present(value)) return null;
  const unparen = stripParens(value);
  const re = /(-?(?:\d+(?:\.\d+)?|\.\d+))\s*%/g;
  const matches = [...unparen.matchAll(re)];
  if (matches.length !== 1) return null;
  const m = matches[0]!;
  const idx = m.index ?? 0;
  if (LOWER_BOUND_QUALIFIER.test(unparen.slice(0, idx))) return null;
  if (LOWER_BOUND_SUFFIX.test(unparen.slice(idx + m[0].length))) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

/** Parse a declared upper-bound rate in [0, 1] from either a percentage ("<= 15%") or decimal ("<= 0.15", "0.15"). */
function capRateValue(value: string | undefined): number | null {
  if (!present(value)) return null;
  const pct = capPercent(value);
  if (pct !== null) return pct / 100;
  const unparen = stripParens(value);
  if (/%/.test(unparen)) return null;
  if (LOWER_BOUND_QUALIFIER.test(unparen) || LOWER_BOUND_SUFFIX.test(unparen)) return null;
  const stripped = unparen.replace(/^\s*(?:<=|≤|at\s+most|max(?:imum)?|up\s+to)\s*/i, '').trim();
  const n = number(stripped);
  return n !== null && isRate(n) ? n : null;
}

function number(value: string | undefined): number | null {
  const text = present(value) ? value.trim().replace(/,/g, '') : '';
  return /^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) ? Number(text) : null;
}

type ResolvedFolderFile =
  | { kind: 'ok'; path: string; file: string }
  | { kind: 'invalid'; path: string }
  | { kind: 'missing'; path: string }
  | { kind: 'escape'; path: string };

/** Resolve a regular file inside `folder`, rejecting traversal, non-regular files, and any symlink inside the repo root. */
function resolveFileInFolder(cwd: string, folder: string, rawPath: string): ResolvedFolderFile {
  const stripped = rawPath.replace(/^`|`$/g, '').trim();
  if (!present(stripped) || isAbsolute(stripped)) return { kind: 'invalid', path: stripped || rawPath };
  const root = resolve(cwd);
  const folderAbs = resolve(root, folder);
  const candidate = stripped.startsWith(folder + '/') ? stripped : join(folder, stripped);
  const target = resolve(root, candidate);
  const relFromFolder = relative(folderAbs, target);
  if (!relFromFolder || relFromFolder.startsWith('..') || isAbsolute(relFromFolder)) return { kind: 'invalid', path: stripped };
  const relFromRoot = relative(root, target);
  if (!relFromRoot || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) return { kind: 'invalid', path: stripped };

  let cur = root;
  for (const part of relFromRoot.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return code === 'ENOENT' ? { kind: 'missing', path: stripped } : { kind: 'escape', path: stripped };
    }
    if (st.isSymbolicLink()) return { kind: 'escape', path: stripped };
  }
  try {
    if (!lstatSync(target).isFile()) return { kind: 'escape', path: stripped };
    const realFolder = realpathSync(folderAbs);
    const realTarget = realpathSync(target);
    const realRel = relative(realFolder, realTarget);
    if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) return { kind: 'escape', path: stripped };
    return { kind: 'ok', path: stripped, file: target };
  } catch {
    return { kind: 'escape', path: stripped };
  }
}

/** In a git checkout with a HEAD commit, verify a receipt file is tracked as a regular blob in HEAD with identical bytes. */
function uncommittedReceiptReason(cwd: string, file: string, diskBytes: Buffer): string | null {
  let gitTop: string;
  try {
    gitTop = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
  if (!gitTop) return null;
  try {
    execFileSync('git', ['-C', gitTop, 'rev-parse', '--verify', '--quiet', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
  let rel: string;
  try {
    rel = relative(realpathSync(gitTop), realpathSync(file)).split(sep).join('/');
  } catch {
    return 'cannot be resolved relative to the git repository root';
  }
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  let treeLine: string;
  try {
    treeLine = execFileSync('git', ['-C', gitTop, 'ls-tree', 'HEAD', '--', rel], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'could not be verified against committed HEAD';
  }
  if (!treeLine) return 'is not committed in HEAD (commit the receipt before running the check)';
  const firstLine = treeLine.split('\n')[0]!;
  const m = /^(\d{6})\s+(\w+)\s+([0-9a-f]{40,64})\t/.exec(firstLine);
  if (!m || m[2] !== 'blob' || m[1] === '120000') return 'is not a committed regular file in HEAD';
  try {
    const committedBytes = execFileSync('git', ['-C', gitTop, 'cat-file', 'blob', m[3]!], { stdio: ['ignore', 'pipe', 'ignore'] });
    if (Buffer.compare(diskBytes, committedBytes) !== 0) {
      return 'differs from its committed HEAD copy (commit or revert working-tree edits before running the check)';
    }
  } catch {
    return 'could not be read from committed HEAD';
  }
  return null;
}

function computeMatrixKappa(mat: Map<string, Map<string, number>>, labels: ReadonlySet<string>, total: number): { agreement: number; kappa: number } {
  let diag = 0;
  let pe = 0;
  for (const a of labels) {
    diag += mat.get(a)?.get(a) ?? 0;
    let rowSum = 0;
    let colSum = 0;
    for (const b of labels) {
      rowSum += mat.get(a)?.get(b) ?? 0;
      colSum += mat.get(b)?.get(a) ?? 0;
    }
    pe += (rowSum / total) * (colSum / total);
  }
  const po = diag / total;
  const kappa = 1 - pe <= 1e-12 ? 0 : (po - pe) / (1 - pe);
  return { agreement: po, kappa };
}

/** Compute unweighted Cohen's kappa and sample size over a confusion matrix (predicted -> actual -> integer count). */
export function confusionKappa(confusion: unknown, label = 'confusion'): ConfusionKappaResult | { problem: string } {
  if (!isRecord(confusion)) return { problem: `${label} must be an object mapping predicted labels to actual counts` };
  const labels = new Set<string>();
  const mat = new Map<string, Map<string, number>>();
  let total = 0;
  for (const [pred, row] of Object.entries(confusion)) {
    if (FORBIDDEN_KEYS.has(pred)) return { problem: `${label} uses forbidden reserved label key "${pred}"` };
    if (isAbstentionLabel(pred)) {
      return { problem: `${label} includes abstention label "${pred}"; exclude "can't tell" outputs from the confusion matrix and report their share in cant_tell_fraction (R138)` };
    }
    if (!isRecord(row)) return { problem: `${label} row "${pred}" must be an object` };
    labels.add(pred);
    let outRow = mat.get(pred);
    if (!outRow) { outRow = new Map<string, number>(); mat.set(pred, outRow); }
    for (const [actual, count] of Object.entries(row)) {
      if (FORBIDDEN_KEYS.has(actual)) return { problem: `${label} uses forbidden reserved label key "${actual}"` };
      if (isAbstentionLabel(actual)) {
        return { problem: `${label} includes abstention label "${actual}"; exclude "can't tell" outputs from the confusion matrix and report their share in cant_tell_fraction (R138)` };
      }
      if (!isFiniteNumber(count) || !Number.isInteger(count) || count < 0) {
        return { problem: `${label} cell [${pred}][${actual}] must be a non-negative integer` };
      }
      labels.add(actual);
      total += count;
      outRow.set(actual, (outRow.get(actual) ?? 0) + count);
    }
  }
  if (total <= 0) return { problem: `${label} must contain at least one labelled output` };
  const { agreement, kappa } = computeMatrixKappa(mat, labels, total);
  return { agreement, kappa, total_sample: total };
}

/** Inverse-probability weighted (IPW) and unweighted Cohen's kappa over a stratified sample's confusion matrices. */
export function ipwKappa(strata: readonly StratifiedStratum[]): IpwKappaResult | { problem: string } {
  if (!Array.isArray(strata) || !strata.length) return { problem: 'stratified kappa requires at least one stratum' };
  const labels = new Set<string>();
  const raw = new Map<string, Map<string, number>>();
  const weighted = new Map<string, Map<string, number>>();
  const addCell = (mat: Map<string, Map<string, number>>, pred: string, actual: string, delta: number) => {
    let row = mat.get(pred);
    if (!row) { row = new Map<string, number>(); mat.set(pred, row); }
    row.set(actual, (row.get(actual) ?? 0) + delta);
  };
  let totalPop = 0;
  let totalSample = 0;

  for (const s of strata) {
    const label = typeof s?.name === 'string' && s.name.trim() ? s.name.trim() : '(unnamed)';
    if (!isFiniteNumber(s?.population_n) || !Number.isInteger(s.population_n) || s.population_n <= 0) return { problem: `stratum "${label}" must have positive integer population_n` };
    if (!isFiniteNumber(s?.sample_n) || !Number.isInteger(s.sample_n) || s.sample_n <= 0) return { problem: `stratum "${label}" must have positive integer sample_n` };
    if (s.sample_n > s.population_n) return { problem: `stratum "${label}" has sample_n (${s.sample_n}) larger than population_n (${s.population_n})` };
    if (!isRecord(s.confusion)) return { problem: `stratum "${label}" has no confusion matrix` };

    const weight = s.population_n / s.sample_n;
    let sum = 0;
    for (const [pred, row] of Object.entries(s.confusion)) {
      if (FORBIDDEN_KEYS.has(pred)) return { problem: `stratum "${label}" confusion uses forbidden reserved label key "${pred}"` };
      if (isAbstentionLabel(pred)) {
        return { problem: `stratum "${label}" confusion includes abstention label "${pred}"; exclude "can't tell" outputs from strata confusion matrices and report their share in cant_tell_fraction (R138)` };
      }
      if (!isRecord(row)) return { problem: `stratum "${label}" confusion row "${pred}" must be an object` };
      labels.add(pred);
      for (const [actual, count] of Object.entries(row)) {
        if (FORBIDDEN_KEYS.has(actual)) return { problem: `stratum "${label}" confusion uses forbidden reserved label key "${actual}"` };
        if (isAbstentionLabel(actual)) {
          return { problem: `stratum "${label}" confusion includes abstention label "${actual}"; exclude "can't tell" outputs from strata confusion matrices and report their share in cant_tell_fraction (R138)` };
        }
        if (!isFiniteNumber(count) || !Number.isInteger(count) || count < 0) return { problem: `stratum "${label}" confusion cell [${pred}][${actual}] must be a non-negative integer` };
        labels.add(actual);
        sum += count;
        addCell(raw, pred, actual, count);
        addCell(weighted, pred, actual, count * weight);
      }
    }
    if (sum !== s.sample_n) return { problem: `stratum "${label}" confusion counts sum to ${sum}, not sample_n (${s.sample_n})` };
    totalPop += s.population_n;
    totalSample += s.sample_n;
  }

  const r = computeMatrixKappa(raw, labels, totalSample);
  const w = computeMatrixKappa(weighted, labels, totalPop);
  return {
    raw_agreement: r.agreement,
    raw_kappa: r.kappa,
    ipw_agreement: w.agreement,
    ipw_kappa: w.kappa,
    total_population: totalPop,
    total_sample: totalSample,
  };
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const FAMILY_PREFIX_ALIASES: ReadonlyMap<string, string> = new Map([
  ['anthropic', 'anthropic'],
  ['claude', 'anthropic'],
  ['openai', 'openai'],
  ['google', 'google'],
  ['gemini', 'google'],
  ['xai', 'xai'],
  ['x-ai', 'xai'],
  ['grok', 'xai'],
  ['deepseek', 'deepseek'],
  ['particle', 'particle'],
  ['particle-ai', 'particle'],
  ['meta', 'meta'],
  ['meta-llama', 'meta'],
  ['moonshot', 'moonshot'],
  ['moonshotai', 'moonshot'],
  ['qwen', 'qwen'],
  ['alibaba', 'qwen'],
  ['zai', 'zai'],
  ['mistral', 'mistral'],
  ['mistralai', 'mistral'],
  ['nvidia', 'nvidia'],
  ['minimax', 'minimax'],
  ['xiaomi', 'xiaomi'],
  ['tencent', 'tencent'],
  ['thinkingmachines', 'thinkingmachines'],
]);

const CANONICAL_FAMILIES = new Set(FAMILY_PREFIX_ALIASES.values());

function normalizeModelToken(raw: string): { prefixFam: string | null; slug: string } {
  const cleaned = stripParens(raw).trim().replace(/^['"`]|['"`]$/g, '').trim().toLowerCase();
  const slash = cleaned.indexOf('/');
  if (slash > 0) {
    const prefix = cleaned.slice(0, slash).trim();
    const rest = cleaned.slice(slash + 1).trim();
    const prefixFam = FAMILY_PREFIX_ALIASES.get(prefix) ?? null;
    const slug = rest.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return { prefixFam, slug };
  }
  const slug = cleaned.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return { prefixFam: null, slug };
}

const BRAND_SLUG_PREFIX_RE = /^(?:claude|gpt|gemini|grok|deepseek|llama|muse|kimi|qwen|glm|nemotron|minimax|mimo|mistral|hy|inkling)-/;

function receiptJudgeMatchesPlan(receiptJudge: string, planJudgeStrings: readonly string[]): boolean {
  const declaredTokens = planJudgeStrings.flatMap(s => splitPanelField(s)).filter(present);
  const receiptTokens = splitPanelField(receiptJudge).filter(present);
  if (!receiptTokens.length || !declaredTokens.length) return false;
  return receiptTokens.every(rt => {
    const rec = normalizeModelToken(rt);
    if (!rec.slug) return false;
    const recFams = providerFamilies(rt);
    const recStripped = rec.slug.replace(BRAND_SLUG_PREFIX_RE, '');
    for (const decl of declaredTokens) {
      const d = normalizeModelToken(decl);
      if (!d.slug) continue;
      if (rec.prefixFam && d.prefixFam && rec.prefixFam !== d.prefixFam) continue;
      if (rec.slug === d.slug) return true;
      const declFams = providerFamilies(decl);
      const sameSingleFam = recFams.length === 1 && declFams.length === 1 && recFams[0] === declFams[0];
      if (sameSingleFam && recStripped && recStripped === d.slug.replace(BRAND_SLUG_PREFIX_RE, '')) return true;
      if (CANONICAL_FAMILIES.has(d.slug) && recFams.length === 1 && recFams[0] === d.slug) return true;
    }
    return false;
  });
}

const FAMILY_MODEL_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:anthropic|claude\d*|opus|sonnet|haiku|fable)\b/gi, 'anthropic'],
  [/\b(?:openai|gpt\d*|codex|astra|sol|terra|luna|o[134](?:-mini|-pro)?)\b/gi, 'openai'],
  [/\b(?:google|gemini\d*|neon|carbon|argon|hydrogen)\b/gi, 'google'],
  [/\b(?:xai|x-ai|grok\d*)\b/gi, 'xai'],
  [/\bdeepseek\d*\b/gi, 'deepseek'],
  [/\bparticle\d*\b/gi, 'particle'],
  [/\b(?:meta(?!-(?:prompt|analysis|eval|model|data|learning|tag|info|review|study)\b)|llama\d*|muse\d*)\b/gi, 'meta'],
  [/\b(?:moonshot|moonshotai|kimi\d*)\b/gi, 'moonshot'],
  [/\b(?:qwen\d*|alibaba)\b/gi, 'qwen'],
  [/\b(?:zai|glm\d*)\b/gi, 'zai'],
  [/\bmistral\d*\b/gi, 'mistral'],
  [/\b(?:nvidia|nemotron\d*)\b/gi, 'nvidia'],
  [/\bminimax\d*\b/gi, 'minimax'],
  [/\b(?:xiaomi|mimo\d*)\b/gi, 'xiaomi'],
  [/\b(?:tencent|hy\d+)\b/gi, 'tencent'],
  [/\b(?:thinkingmachines|inkling\d*)\b/gi, 'thinkingmachines'],
];

/** Resolve all recognized canonical provider families in order of first appearance (after stripping parentheticals). */
export function providerFamilies(value: string | undefined): string[] {
  if (!present(value)) return [];
  const trimmed = value.trim().replace(/^['"`]|['"`]$/g, '').trim();
  if (!trimmed) return [];
  const head = trimmed.replace(/\([^)]*\)/g, ' ').trim();
  if (!head) return [];
  const lower = head.toLowerCase();
  const direct = FAMILY_PREFIX_ALIASES.get(lower);
  if (direct) return [direct];
  const hits: Array<{ index: number; len: number; fam: string }> = [];
  for (const [re, fam] of FAMILY_MODEL_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(head)) !== null) {
      hits.push({ index: m.index, len: m[0].length, fam });
    }
  }
  const slashPrefixRe = /(?:^|[\s,;+])([a-z0-9-]+)\//gi;
  let sm: RegExpExecArray | null;
  while ((sm = slashPrefixRe.exec(head)) !== null) {
    const alias = FAMILY_PREFIX_ALIASES.get(sm[1]!.toLowerCase());
    if (alias) hits.push({ index: sm.index, len: sm[1]!.length, fam: alias });
  }
  hits.sort((a, b) => a.index - b.index || b.len - a.len);
  const out: string[] = [];
  for (const h of hits) {
    if (!out.includes(h.fam)) out.push(h.fam);
  }
  return out;
}

/** Resolve the first recognized canonical provider family from a provider/model string or family label; returns null for unknown tokens. */
export function providerFamily(value: string | undefined): string | null {
  return providerFamilies(value)[0] ?? null;
}

/** R138 family-weighted majority: canonicalizes provider families so each family holds 1.0 total vote split equally across its voters; ties return "can't tell". */
export function familyWeightedMajority(votes: readonly PanelVote[]): FamilyMajorityResult {
  const countsByFamily = new Map<string, number>();
  const normalized: Array<{ family: string; label: string }> = [];
  for (const v of votes) {
    const rawFam = typeof v?.family === 'string' ? v.family.trim() : '';
    const lbl = typeof v?.label === 'string' ? v.label.trim() : '';
    if (!rawFam || !lbl) continue;
    if (FORBIDDEN_KEYS.has(lbl)) {
      throw new Error(`forbidden reserved label key "${lbl}" in familyWeightedMajority (R138)`);
    }
    const fams = providerFamilies(rawFam);
    if (fams.length !== 1) {
      throw new Error(fams.length === 0
        ? `unknown provider family "${rawFam}" in familyWeightedMajority (R138)`
        : `ambiguous multi-family voter "${rawFam}" (${fams.join(', ')}) in familyWeightedMajority (R138)`);
    }
    const fam = fams[0]!;
    normalized.push({ family: fam, label: lbl });
    countsByFamily.set(fam, (countsByFamily.get(fam) ?? 0) + 1);
  }
  const scoreMap = new Map<string, number>();
  for (const v of normalized) {
    const w = 1 / countsByFamily.get(v.family)!;
    scoreMap.set(v.label, (scoreMap.get(v.label) ?? 0) + w);
  }
  const totalWeight = countsByFamily.size;
  let bestLabel = "can't tell";
  let bestWeight = 0;
  for (const [label, weight] of scoreMap.entries()) {
    if (weight > bestWeight) {
      bestWeight = weight;
      bestLabel = label;
    }
  }
  const weights: Record<string, number> = Object.create(null);
  for (const [label, weight] of scoreMap.entries()) weights[label] = weight;
  const strict = totalWeight > 0 && bestWeight > totalWeight / 2 + 1e-12;
  return {
    label: strict ? bestLabel : "can't tell",
    weights: { ...weights },
    total_weight: totalWeight,
    tie: !strict,
  };
}

/** Parse a model-family/judge pairing label (e.g. "claude/astra", "openai -> opus-5.5") into tested and judge parts. */
function parsePairingSpec(pairing: string): { tested?: string; judge?: string } {
  const cleaned = pairing.trim();
  if (!cleaned) return {};
  const sep = /\s*(?:->|→|\bjudged\s+by\b|\bjudge:|;|\s\/\s)\s*/i;
  if (sep.test(cleaned)) {
    const parts = cleaned.split(sep).map(s => s.trim()).filter(Boolean);
    if (parts.length >= 2) return { tested: parts.slice(0, -1).join(' '), judge: parts[parts.length - 1] };
  }
  const slash = cleaned.indexOf('/');
  if (slash > 0 && slash < cleaned.length - 1) {
    const left = cleaned.slice(0, slash).trim();
    const right = cleaned.slice(slash + 1).trim();
    const leftLow = left.toLowerCase();
    const leftPrefixFam = FAMILY_PREFIX_ALIASES.get(leftLow);
    const rightFams = providerFamilies(right);
    if (
      (CANONICAL_FAMILIES.has(leftLow) || leftLow === 'moonshotai')
      && leftPrefixFam
      && right.includes('-')
      && rightFams.length === 1
      && rightFams[0] === leftPrefixFam
      && !cleaned.includes(' ')
    ) {
      return { tested: cleaned };
    }
    const leftFams = providerFamilies(left);
    if (leftFams.length && rightFams.length) {
      return { tested: left, judge: right };
    }
  }
  return {};
}

function canonicalPairing(rawPairing: string, explicitJudge?: string): { key: string; testedFams: string[]; judgeFams: string[]; label: string } | { error: string } {
  const parsed = parsePairingSpec(rawPairing);
  const testedFams = parsed.tested ? providerFamilies(parsed.tested) : [];
  const pairingJudgeFams = parsed.judge ? providerFamilies(parsed.judge) : [];
  const explicitJudgeFams = present(explicitJudge) ? providerFamilies(explicitJudge) : [];

  if (present(explicitJudge) && !explicitJudgeFams.length) {
    return { error: `judge model "${explicitJudge.trim()}" cannot be resolved to a recognized provider family` };
  }
  if (testedFams.length > 1) {
    return { error: `pairing "${rawPairing.trim()}" pools multiple tested model families (${testedFams.join(', ')}); give each tested family its own pairing row so every pairing meets the 25-output floor` };
  }
  if (parsed.judge && present(explicitJudge)) {
    if (!pairingJudgeFams.length) {
      return { error: `pairing "${rawPairing.trim()}" must name a recognized judge model family` };
    }
    const pKey = [...pairingJudgeFams].sort().join('+');
    const eKey = [...explicitJudgeFams].sort().join('+');
    if (pKey !== eKey) {
      return { error: `pairing "${rawPairing.trim()}" names judge family "${pKey}", which conflicts with judge model "${explicitJudge.trim()}" ("${eKey}")` };
    }
    const pjNorm = normalizeModelToken(parsed.judge).slug;
    const ejNorm = normalizeModelToken(explicitJudge).slug;
    if (pjNorm && !FAMILY_PREFIX_ALIASES.has(pjNorm) && ejNorm && !ejNorm.includes(pjNorm) && !pjNorm.includes(ejNorm)) {
      return { error: `pairing "${rawPairing.trim()}" names judge "${parsed.judge.trim()}", which conflicts with judge model "${explicitJudge.trim()}"` };
    }
  }
  const judgeFams = explicitJudgeFams.length ? explicitJudgeFams : pairingJudgeFams;
  if (judgeFams.length > 1) {
    return { error: `pairing "${rawPairing.trim()}" lists multiple judge model families (${judgeFams.join(', ')}); specify one judge family per pairing row` };
  }
  if (!testedFams.length || !judgeFams.length) {
    return { error: `pairing "${rawPairing.trim()}" must name both a recognized tested model family and a recognized judge model family (for example "claude/astra" or "anthropic -> openai")` };
  }
  const key = `${testedFams[0]}->${judgeFams[0]}`;
  return { key, testedFams, judgeFams, label: rawPairing.trim() };
}

function splitPanelField(raw: string): string[] {
  return raw.split(/\s*(?:[,;+]|\band\b)\s*/i).map(s => s.trim()).filter(Boolean);
}

function panelFamiliesProblems(
  rawFamilies: unknown,
  judgeModels: string | readonly string[] | undefined,
  prefix: string,
): string[] {
  if (!Array.isArray(rawFamilies) || !rawFamilies.length) {
    return [`${prefix} must list at least ${MIN_PANEL_FAMILIES} independent provider families in panel_families (seat a 4th family such as xai, deepseek, or meta whenever excluding the judge leaves fewer than ${MIN_PANEL_FAMILIES}) (R138)`];
  }
  const problems: string[] = [];
  const unique = new Set<string>();
  for (const entry of rawFamilies) {
    if (typeof entry !== 'string' || !present(entry)) {
      problems.push(`${prefix} panel_families entries must be non-empty provider family names (R138)`);
      continue;
    }
    const fams = providerFamilies(entry);
    if (!fams.length) {
      problems.push(`${prefix} panel_families entry "${entry}" is not a recognized provider family name (R138)`);
      continue;
    }
    if (fams.length > 1) {
      problems.push(`${prefix} panel_families entry "${entry}" names multiple families (${fams.join(', ')}); list one provider family per entry (R138)`);
      continue;
    }
    unique.add(fams[0]!);
  }
  const judges = (Array.isArray(judgeModels) ? judgeModels : judgeModels !== undefined ? [judgeModels] : [])
    .filter((j): j is string => present(j) && !/^(none|no)\b/i.test(j));
  const excludedJudgeFams = new Set<string>();
  for (const jm of judges) {
    const jfams = providerFamilies(jm);
    if (!jfams.length) {
      problems.push(`${prefix} cannot resolve provider family from judge model "${jm}" to enforce own-family exclusion (R138)`);
    } else {
      for (const jf of jfams) excludedJudgeFams.add(jf);
    }
  }
  for (const jf of excludedJudgeFams) {
    if (unique.has(jf)) {
      problems.push(`${prefix} panel_families includes the judge's own provider family "${jf}"; exclude the judge's family and seat an independent replacement family (R138)`);
    }
  }
  if (unique.size < MIN_PANEL_FAMILIES) {
    problems.push(`${prefix} panel has only ${unique.size} distinct provider ${unique.size === 1 ? 'family' : 'families'} (${[...unique].join(', ') || 'none'}); calibration requires at least ${MIN_PANEL_FAMILIES} independent families (seat a 4th family such as xai, deepseek, or meta when a family sits out) (R138)`);
  }
  return problems;
}

function cantTellProblems(
  fraction: unknown,
  declaredCap: unknown,
  planCap: number,
  required: boolean,
  prefix: string,
): string[] {
  const problems: string[] = [];
  let effectiveCap = Math.min(MAX_CANT_TELL_FRACTION, planCap);
  if (declaredCap !== undefined) {
    if (!isRate(declaredCap) || declaredCap > MAX_CANT_TELL_FRACTION + RATE_EPS) {
      problems.push(`${prefix} max_cant_tell_fraction must be in [0, ${MAX_CANT_TELL_FRACTION}] (at most 15%) (R138)`);
    } else {
      if (declaredCap > planCap + RATE_EPS) {
        problems.push(`${prefix} max_cant_tell_fraction (${(declaredCap * 100).toFixed(1)}%) loosens the plan's ${(planCap * 100).toFixed(1)}% cap (R138)`);
      }
      effectiveCap = Math.min(effectiveCap, declaredCap);
    }
  }
  if (fraction === undefined) {
    if (required) {
      problems.push(`${prefix} must report cant_tell_fraction (dropped "can't tell" share, max ${(effectiveCap * 100).toFixed(0)}%) (R138)`);
    }
    return problems;
  }
  if (!isRate(fraction)) {
    problems.push(`${prefix} cant_tell_fraction must be a rate between 0 and 1 (R138)`);
  } else if (fraction > effectiveCap + RATE_EPS) {
    problems.push(`${prefix} dropped "can't tell" fraction ${(fraction * 100).toFixed(1)}% exceeds the ${(effectiveCap * 100).toFixed(1)}% calibration ceiling (R138)`);
  }
  return problems;
}

interface ParsedParityBlock {
  problems: string[];
  armTotals: Map<string, number>;
  armNames: Map<string, string>;
  armMetrics: Map<string, ArmFpFnMetrics>;
  totalSamples: number;
  sumTp: number;
  sumFp: number;
  sumTn: number;
  sumFn: number;
  fpGap: number | null;
  fnGap: number | null;
  missingDenominator: boolean;
}

const POS_CLASS_LABELS = new Set(['pass', 'passed', 'true', 'yes', '1', 'pos', 'positive', 'valid', 'good', 'win', 'correct', 'agree']);
const NEG_CLASS_LABELS = new Set(['fail', 'failed', 'false', 'no', '0', 'neg', 'negative', 'invalid', 'bad', 'loss', 'incorrect', 'disagree']);

function ownCell(mat: Record<string, Record<string, number>>, pred: string, actual: string): number {
  if (!Object.hasOwn(mat, pred)) return 0;
  const row = mat[pred];
  if (!row || !Object.hasOwn(row, actual)) return 0;
  return row[actual] ?? 0;
}

function sumConfusionMatrices(matrices: Array<Record<string, Record<string, number>>>): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = Object.create(null);
  for (const mat of matrices) {
    for (const [pred, row] of Object.entries(mat)) {
      if (FORBIDDEN_KEYS.has(pred)) continue;
      if (!Object.hasOwn(out, pred)) out[pred] = Object.create(null);
      const dest = out[pred]!;
      for (const [actual, val] of Object.entries(row)) {
        if (FORBIDDEN_KEYS.has(actual)) continue;
        dest[actual] = (Object.hasOwn(dest, actual) ? dest[actual]! : 0) + val;
      }
    }
  }
  return out;
}

function confusionMatricesEqual(a: Record<string, Record<string, number>>, b: Record<string, Record<string, number>>): boolean {
  const rows = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const r of rows) {
    const ra = Object.hasOwn(a, r) ? a[r]! : null;
    const rb = Object.hasOwn(b, r) ? b[r]! : null;
    const cols = new Set([...(ra ? Object.keys(ra) : []), ...(rb ? Object.keys(rb) : [])]);
    for (const c of cols) {
      const va = ra && Object.hasOwn(ra, c) ? ra[c]! : 0;
      const vb = rb && Object.hasOwn(rb, c) ? rb[c]! : 0;
      if (va !== vb) return false;
    }
  }
  return true;
}

function activeMatrixLabels(matrices: Iterable<Record<string, Record<string, number>>>): string[] {
  const labels = new Set<string>();
  for (const mat of matrices) {
    for (const [pred, row] of Object.entries(mat)) {
      if (FORBIDDEN_KEYS.has(pred)) continue;
      for (const [actual, val] of Object.entries(row)) {
        if (FORBIDDEN_KEYS.has(actual)) continue;
        if (val > 0) {
          labels.add(pred);
          labels.add(actual);
        }
      }
    }
  }
  return [...labels].sort();
}

function matrixPredictedTotals(mat: Record<string, Record<string, number>>): Map<string, number> {
  const totals = new Map<string, number>();
  for (const [pred, row] of Object.entries(mat)) {
    if (FORBIDDEN_KEYS.has(pred)) continue;
    let sum = 0;
    for (const [actual, val] of Object.entries(row)) {
      if (FORBIDDEN_KEYS.has(actual)) continue;
      sum += val;
    }
    if (sum > 0) totals.set(pred, sum);
  }
  return totals;
}

type DerivedArmMatrixKind =
  | { kind: 'degenerate'; labels: string[] }
  | { kind: 'binary'; derived: Record<string, ArmFpFnMetrics>; ambiguousOrientation: boolean }
  | { kind: 'multiclass'; labels: string[] };

/** Classify arm confusion matrices by active (positive-support) labels; ignore zero-support dummy rows/columns. */
function classifyArmMatrices(
  armMats: ReadonlyMap<string, { name: string; mat: Record<string, Record<string, number>> }>,
): DerivedArmMatrixKind {
  const labels = activeMatrixLabels([...armMats.values()].map(v => v.mat));
  if (labels.length < 2) return { kind: 'degenerate', labels };
  if (labels.length > 2) return { kind: 'multiclass', labels };
  const [l0, l1] = labels as [string, string];
  const l0Low = l0.toLowerCase();
  const l1Low = l1.toLowerCase();
  const recognizedPos = POS_CLASS_LABELS.has(l0Low) && NEG_CLASS_LABELS.has(l1Low) ? l0
    : POS_CLASS_LABELS.has(l1Low) && NEG_CLASS_LABELS.has(l0Low) ? l1
    : null;
  const pos = recognizedPos ?? l0;
  const neg = pos === l0 ? l1 : l0;
  const derived: Record<string, ArmFpFnMetrics> = Object.create(null);
  for (const { name, mat } of armMats.values()) {
    derived[name] = {
      tp: ownCell(mat, pos, pos),
      fp: ownCell(mat, pos, neg),
      fn: ownCell(mat, neg, pos),
      tn: ownCell(mat, neg, neg),
    };
  }
  return { kind: 'binary', derived, ambiguousOrientation: recognizedPos === null };
}

function reconcileFpFnWithMatrix(
  fp: Pick<ParsedParityBlock, 'totalSamples' | 'sumTp' | 'sumFp' | 'sumTn' | 'sumFn'>,
  matrix: Record<string, Record<string, number>>,
  matrixLabel: string,
  prefix: string,
  fpLabel = 'per_arm_fp_fn',
): string[] {
  if (fp.totalSamples <= 0) return [];
  let matTotal = 0;
  let matDiag = 0;
  for (const [pred, row] of Object.entries(matrix)) {
    for (const [actual, val] of Object.entries(row)) {
      matTotal += val;
      if (pred === actual) matDiag += val;
    }
  }
  const matOff = matTotal - matDiag;
  const sumDiag = fp.sumTp + fp.sumTn;
  const sumOff = fp.sumFp + fp.sumFn;
  const problems: string[] = [];
  if (fp.totalSamples !== matTotal) {
    problems.push(`${prefix} ${fpLabel} total (${fp.totalSamples}) does not match ${matrixLabel} sample total (${matTotal}) (R78)`);
    return problems;
  }
  if (sumDiag !== matDiag || sumOff !== matOff) {
    problems.push(`${prefix} ${fpLabel} agreement cells (tp+tn=${sumDiag}, fp+fn=${sumOff}) do not match ${matrixLabel} (diagonal=${matDiag}, off-diagonal=${matOff}) (R78)`);
    return problems;
  }
  const labels = activeMatrixLabels([matrix]);
  if (labels.length === 2) {
    const [l0, l1] = labels as [string, string];
    const l0Low = l0.toLowerCase();
    const l1Low = l1.toLowerCase();
    const pos = POS_CLASS_LABELS.has(l0Low) && NEG_CLASS_LABELS.has(l1Low) ? l0
      : POS_CLASS_LABELS.has(l1Low) && NEG_CLASS_LABELS.has(l0Low) ? l1
      : null;
    if (pos !== null) {
      const neg = pos === l0 ? l1 : l0;
      const mTp = ownCell(matrix, pos, pos);
      const mFp = ownCell(matrix, pos, neg);
      const mFn = ownCell(matrix, neg, pos);
      const mTn = ownCell(matrix, neg, neg);
      if (fp.sumTp !== mTp || fp.sumFp !== mFp || fp.sumFn !== mFn || fp.sumTn !== mTn) {
        problems.push(`${prefix} ${fpLabel} cell totals (tp=${fp.sumTp}, fp=${fp.sumFp}, fn=${fp.sumFn}, tn=${fp.sumTn}) do not match ${matrixLabel} (tp=${mTp}, fp=${mFp}, fn=${mFn}, tn=${mTn}) (R78)`);
      }
    } else {
      const a = ownCell(matrix, l0, l0);
      const b = ownCell(matrix, l0, l1);
      const c = ownCell(matrix, l1, l0);
      const d = ownCell(matrix, l1, l1);
      const orient0 = fp.sumTp === a && fp.sumFp === b && fp.sumFn === c && fp.sumTn === d;
      const orient1 = fp.sumTp === d && fp.sumFp === c && fp.sumFn === b && fp.sumTn === a;
      if (!orient0 && !orient1) {
        problems.push(`${prefix} ${fpLabel} cell totals (tp=${fp.sumTp}, fp=${fp.sumFp}, fn=${fp.sumFn}, tn=${fp.sumTn}) do not match ${matrixLabel} under either binary label orientation (R78)`);
      }
    }
  }
  return problems;
}

function parseFpFnBlock(
  parity: unknown,
  expectedArms: readonly string[],
  plannedPerArm: ReadonlyMap<string, number>,
  plannedPerArmKappa: ReadonlyMap<string, number>,
  perArmFloor: number,
  fieldLabel: string,
  prefix: string,
): ParsedParityBlock {
  const armTotals = new Map<string, number>();
  const armNames = new Map<string, string>();
  const armMetrics = new Map<string, ArmFpFnMetrics>();
  if (!isRecord(parity) || !Object.keys(parity).length) {
    return {
      problems: [`${prefix} is missing ${fieldLabel} per-arm counts (R78)`],
      armTotals,
      armNames,
      armMetrics,
      totalSamples: 0,
      sumTp: 0,
      sumFp: 0,
      sumTn: 0,
      sumFn: 0,
      fpGap: null,
      fnGap: null,
      missingDenominator: true,
    };
  }
  const problems: string[] = [];
  const byLower = new Map<string, { name: string; metrics: unknown }>();
  for (const [arm, metrics] of Object.entries(parity)) {
    if (FORBIDDEN_KEYS.has(arm)) {
      problems.push(`${prefix} ${fieldLabel} uses forbidden reserved arm key "${arm}" (R78)`);
      continue;
    }
    const lower = arm.toLowerCase();
    if (byLower.has(lower)) {
      problems.push(`${prefix} ${fieldLabel} has duplicate entries for arm "${arm}" (R78)`);
      continue;
    }
    byLower.set(lower, { name: arm, metrics });
  }
  const expectedLower = new Set(expectedArms.map(a => a.toLowerCase()));
  for (const arm of expectedArms) {
    if (!byLower.has(arm.toLowerCase())) {
      problems.push(`${prefix} ${fieldLabel} is missing arm "${arm}" (R78)`);
    }
  }
  if (expectedLower.size) {
    for (const [key, { name }] of byLower.entries()) {
      if (!expectedLower.has(key)) {
        problems.push(`${prefix} ${fieldLabel} has unknown arm "${name}" not in pilot arms (R78)`);
      }
    }
  }
  const fprs: number[] = [];
  const fnrs: number[] = [];
  let missingDenominator = false;
  let totalSamples = 0;
  let sumTp = 0;
  let sumFp = 0;
  let sumTn = 0;
  let sumFn = 0;

  for (const [key, { name, metrics }] of byLower.entries()) {
    if (!isRecord(metrics)) {
      problems.push(`${prefix} ${fieldLabel}["${name}"] must be an object with integer tp, fp, tn, fn (R78)`);
      continue;
    }
    const m = metrics as Partial<ArmFpFnMetrics>;
    const okTp = isFiniteNumber(m.tp) && Number.isInteger(m.tp) && m.tp >= 0;
    const okFp = isFiniteNumber(m.fp) && Number.isInteger(m.fp) && m.fp >= 0;
    const okTn = isFiniteNumber(m.tn) && Number.isInteger(m.tn) && m.tn >= 0;
    const okFn = isFiniteNumber(m.fn) && Number.isInteger(m.fn) && m.fn >= 0;
    if (!okTp || !okFp || !okTn || !okFn) {
      problems.push(`${prefix} ${fieldLabel}["${name}"] must have non-negative integer tp, fp, tn, fn counts so FPR=fp/(fp+tn) and FNR=fn/(fn+tp) use true class denominators (R78)`);
      continue;
    }
    const total = m.tp! + m.fp! + m.tn! + m.fn!;
    if (total <= 0) {
      problems.push(`${prefix} ${fieldLabel}["${name}"] must have tp + fp + tn + fn > 0 (R78)`);
      continue;
    }
    if (m.n !== undefined && (!isFiniteNumber(m.n) || !Number.isInteger(m.n) || m.n !== total)) {
      problems.push(`${prefix} ${fieldLabel}["${name}"].n (${String(m.n)}) does not equal tp + fp + tn + fn (${total}) (R78)`);
    }
    armTotals.set(key, total);
    armNames.set(key, name);
    armMetrics.set(key, { tp: m.tp!, fp: m.fp!, tn: m.tn!, fn: m.fn! });
    totalSamples += total;
    sumTp += m.tp!;
    sumFp += m.fp!;
    sumTn += m.tn!;
    sumFn += m.fn!;
    const minArm = Math.max(perArmFloor, plannedPerArm.get(key) ?? 0);
    if (minArm > 0 && total < minArm) {
      problems.push(`${prefix} ${fieldLabel}["${name}"] has ${total} labelled outputs, below the ${minArm} arm floor (R78)`);
    }
    const armKappaBar = plannedPerArmKappa.get(key) ?? MIN_KAPPA;
    const armK = confusionKappa({ pass: { pass: m.tp!, fail: m.fp! }, fail: { pass: m.fn!, fail: m.tn! } }, `${fieldLabel}["${name}"]`);
    if ('problem' in armK) {
      problems.push(`${prefix} ${armK.problem} (R78)`);
    } else if (armK.kappa < armKappaBar - KAPPA_EPS) {
      problems.push(`${prefix} ${fieldLabel}["${name}"] has kappa ${armK.kappa.toFixed(3)}, below its ${armKappaBar} arm bar (R78)`);
    }
    const actualNeg = m.fp! + m.tn!;
    const actualPos = m.fn! + m.tp!;
    if (actualNeg === 0) {
      missingDenominator = true;
      problems.push(`${prefix} ${fieldLabel}["${name}"] has 0 actual negatives (fp + tn = 0), so false-positive rate cannot be compared across arms (R78)`);
    } else {
      fprs.push(m.fp! / actualNeg);
    }
    if (actualPos === 0) {
      missingDenominator = true;
      problems.push(`${prefix} ${fieldLabel}["${name}"] has 0 actual positives (fn + tp = 0), so false-negative rate cannot be compared across arms (R78)`);
    } else {
      fnrs.push(m.fn! / actualPos);
    }
  }
  const fpGap = fprs.length >= 2 ? Math.max(...fprs) - Math.min(...fprs) : null;
  const fnGap = fnrs.length >= 2 ? Math.max(...fnrs) - Math.min(...fnrs) : null;
  return { problems, armTotals, armNames, armMetrics, totalSamples, sumTp, sumFp, sumTn, sumFn, fpGap, fnGap, missingDenominator };
}

function resolveEffectiveGap(declaredMaxGap: unknown, planMaxGap: number, prefix: string): { effectiveGap: number; problems: string[] } {
  const problems: string[] = [];
  let effectiveGap = Math.min(MAX_ARM_FP_FN_GAP, planMaxGap);
  if (declaredMaxGap !== undefined) {
    if (!isRate(declaredMaxGap) || declaredMaxGap > MAX_ARM_FP_FN_GAP + RATE_EPS) {
      problems.push(`${prefix} max_fp_fn_gap must be in [0, ${MAX_ARM_FP_FN_GAP}] (R78)`);
    } else {
      if (declaredMaxGap > planMaxGap + RATE_EPS) {
        problems.push(`${prefix} max_fp_fn_gap (${(declaredMaxGap * 100).toFixed(1)} pp) loosens the plan's ${(planMaxGap * 100).toFixed(1)} pp bound (R78)`);
      }
      effectiveGap = Math.min(effectiveGap, declaredMaxGap);
    }
  }
  return { effectiveGap, problems };
}

function perArmFpFnProblems(
  parity: unknown,
  bounds: Pick<JudgeEvidenceBounds, 'expectedArms' | 'plannedPerArm' | 'plannedPerArmKappa' | 'requiredTotal' | 'requiredPerArmFloor' | 'requiredRawKappa' | 'maxFpFnGap'>,
  declaredMaxGap: unknown,
  rescored: unknown,
  rescoreNote: unknown,
  rescoredParity: unknown,
  prefix: string,
  fieldLabel = 'per_arm_fp_fn',
  opts: { ambiguousOrientation?: boolean; allowMissingRescoreFpFn?: boolean } = {},
): ParsedParityBlock & { rescoreParsed: ParsedParityBlock | null } {
  const { effectiveGap, problems } = resolveEffectiveGap(declaredMaxGap, bounds.maxFpFnGap, prefix);
  const parsed = parseFpFnBlock(parity, bounds.expectedArms, bounds.plannedPerArm, bounds.plannedPerArmKappa, bounds.requiredPerArmFloor, fieldLabel, prefix);
  problems.push(...parsed.problems);
  const fpOver = parsed.fpGap !== null && parsed.fpGap > effectiveGap + RATE_EPS;
  const fnOver = parsed.fnGap !== null && parsed.fnGap > effectiveGap + RATE_EPS;
  let rescoreParsed: ParsedParityBlock | null = null;

  if (rescored === true || rescoredParity !== undefined) {
    if (rescored !== true) {
      problems.push(`${prefix} supplies rescored_per_arm_fp_fn without skewed_strata_rescored=true (R78)`);
    } else if (typeof rescoreNote !== 'string' || !present(rescoreNote)) {
      problems.push(`${prefix} sets skewed_strata_rescored=true without skewed_strata_rescore_note documenting the panel rescore (R78)`);
    }
    if (rescoredParity === undefined) {
      if (!opts.allowMissingRescoreFpFn) {
        problems.push(`${prefix} sets skewed_strata_rescored=true without rescored_per_arm_fp_fn counts proving post-rescore parity (R78)`);
      }
    } else {
      const rp = parseFpFnBlock(rescoredParity, bounds.expectedArms, bounds.plannedPerArm, bounds.plannedPerArmKappa, bounds.requiredPerArmFloor, 'rescored_per_arm_fp_fn', prefix);
      rescoreParsed = rp;
      problems.push(...rp.problems);
      if (rp.totalSamples > 0) {
        if (rp.totalSamples < bounds.requiredTotal) {
          problems.push(`${prefix} rescored_per_arm_fp_fn has ${rp.totalSamples} labelled outputs, below the required ${bounds.requiredTotal} (R78)`);
        }
        const pooledRescored = confusionKappa(
          { pass: { pass: rp.sumTp, fail: rp.sumFp }, fail: { pass: rp.sumFn, fail: rp.sumTn } },
          'rescored_per_arm_fp_fn',
        );
        if ('problem' in pooledRescored) problems.push(`${prefix} ${pooledRescored.problem} (R78)`);
        else if (pooledRescored.kappa < bounds.requiredRawKappa - KAPPA_EPS) {
          problems.push(`${prefix} pooled kappa ${pooledRescored.kappa.toFixed(3)} from rescored_per_arm_fp_fn is below ${bounds.requiredRawKappa} (R78)`);
        }
      }
      // Panel rescoring may change panel ground-truth labels, never the judge's predicted-class totals.
      const sharedKeys = [...parsed.armMetrics.keys()].filter(k => rp.armMetrics.has(k));
      const allDirect = sharedKeys.every(k => {
        const o = parsed.armMetrics.get(k)!;
        const r = rp.armMetrics.get(k)!;
        return r.tp + r.fp === o.tp + o.fp && r.fn + r.tn === o.fn + o.tn;
      });
      const allSwapped = opts.ambiguousOrientation === true && sharedKeys.length > 0 && sharedKeys.every(k => {
        const o = parsed.armMetrics.get(k)!;
        const r = rp.armMetrics.get(k)!;
        return r.tp + r.fp === o.fn + o.tn && r.fn + r.tn === o.tp + o.fp;
      });
      if (!allDirect && !allSwapped) {
        for (const key of sharedKeys) {
          const o = parsed.armMetrics.get(key)!;
          const r = rp.armMetrics.get(key)!;
          const label = parsed.armNames.get(key) ?? key;
          const origN = o.tp + o.fp + o.fn + o.tn;
          const rescN = r.tp + r.fp + r.fn + r.tn;
          if (rescN !== origN) {
            problems.push(`${prefix} rescored_per_arm_fp_fn["${label}"] has ${rescN} labelled outputs, not the original ${fieldLabel} count (${origN}) (R78)`);
          } else if (r.tp + r.fp !== o.tp + o.fp || r.fn + r.tn !== o.fn + o.tn) {
            problems.push(`${prefix} rescored_per_arm_fp_fn["${label}"] changed judge predicted-class totals (pred_pos ${o.tp + o.fp}->${r.tp + r.fp}, pred_neg ${o.fn + o.tn}->${r.fn + r.tn}); panel rescoring can change panel labels, never the judge's predictions (R78)`);
          }
        }
      }
      if (rp.fpGap !== null && rp.fpGap > effectiveGap + RATE_EPS) {
        problems.push(`${prefix} rescored per-arm FPR spread ${(rp.fpGap * 100).toFixed(1)} pp still exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
      }
      if (rp.fnGap !== null && rp.fnGap > effectiveGap + RATE_EPS) {
        problems.push(`${prefix} rescored per-arm FNR spread ${(rp.fnGap * 100).toFixed(1)} pp still exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
      }
    }
  }
  if ((fpOver || fnOver) && rescored !== true) {
    if (fpOver) {
      problems.push(`${prefix} per-arm FPR spread ${(parsed.fpGap! * 100).toFixed(1)} pp exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
    }
    if (fnOver) {
      problems.push(`${prefix} per-arm FNR spread ${(parsed.fnGap! * 100).toFixed(1)} pp exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
    }
  }
  return { ...parsed, rescoreParsed, problems };
}

interface JudgeEvidenceInput {
  sampling?: unknown;
  cant_tell_fraction?: unknown;
  cant_tell_count?: unknown;
  dropped_count?: unknown;
  total_presented?: unknown;
  max_cant_tell_fraction?: unknown;
  confusion?: unknown;
  per_arm_confusion?: unknown;
  strata?: unknown;
  rescored_strata?: unknown;
  per_arm_fp_fn?: unknown;
  max_fp_fn_gap?: unknown;
  skewed_strata_rescored?: unknown;
  skewed_strata_rescore_note?: unknown;
  rescored_per_arm_fp_fn?: unknown;
  rescored_per_arm_confusion?: unknown;
}

function validateJudgeEvidence(
  ev: JudgeEvidenceInput,
  bounds: JudgeEvidenceBounds,
  prefix: string,
  opts: { requireEvidence: boolean; checkMaxGapAgainstPlan: boolean },
): string[] {
  const problems: string[] = [];
  if (ev.sampling !== undefined && ev.sampling !== 'stratified' && ev.sampling !== 'unstratified') {
    problems.push(`${prefix} sampling must be "stratified" or "unstratified" (R78)`);
  }
  if (bounds.stratified && ev.sampling === 'unstratified') {
    problems.push(`${prefix} declares sampling="unstratified" but the plan specifies stratified sampling (R78)`);
  }
  if (ev.skewed_strata_rescored !== undefined && typeof ev.skewed_strata_rescored !== 'boolean') {
    problems.push(`${prefix} skewed_strata_rescored must be a boolean (R78)`);
  }
  const isStratified = bounds.stratified || ev.sampling === 'stratified';
  problems.push(...cantTellProblems(ev.cant_tell_fraction, ev.max_cant_tell_fraction, bounds.maxCantTellFraction, opts.requireEvidence, prefix));
  if (
    bounds.declaredCantTellFraction !== undefined
    && bounds.declaredCantTellFraction !== null
    && isRate(ev.cant_tell_fraction)
    && Math.abs(bounds.declaredCantTellFraction - ev.cant_tell_fraction) > 0.005
  ) {
    problems.push(`${prefix} reports cant_tell_fraction ${(ev.cant_tell_fraction * 100).toFixed(1)}%, which disagrees with the plan's ${(bounds.declaredCantTellFraction * 100).toFixed(1)}% (R138)`);
  }
  const declaredMaxGap = opts.checkMaxGapAgainstPlan ? ev.max_fp_fn_gap : undefined;

  const parsePerArmConfusionBlock = (raw: unknown, fieldLabel = 'per_arm_confusion'): {
    armMats: Map<string, { name: string; mat: Record<string, Record<string, number>> }>;
    summed: Record<string, Record<string, number>> | null;
    totalSamples: number;
    problems: string[];
  } => {
    const out = new Map<string, { name: string; mat: Record<string, Record<string, number>> }>();
    const errs: string[] = [];
    if (!isRecord(raw) || !Object.keys(raw).length) {
      return { armMats: out, summed: null, totalSamples: 0, problems: [`${prefix} ${fieldLabel} must be a non-empty map from arm name to confusion matrix (R78)`] };
    }
    const byLower = new Map<string, { name: string; mat: unknown }>();
    for (const [arm, mat] of Object.entries(raw)) {
      if (FORBIDDEN_KEYS.has(arm)) {
        errs.push(`${prefix} ${fieldLabel} uses forbidden reserved arm key "${arm}" (R78)`);
        continue;
      }
      const lower = arm.toLowerCase();
      if (byLower.has(lower)) {
        errs.push(`${prefix} ${fieldLabel} has duplicate entries for arm "${arm}" (R78)`);
        continue;
      }
      byLower.set(lower, { name: arm, mat });
    }
    const expectedLower = new Set(bounds.expectedArms.map(a => a.toLowerCase()));
    for (const arm of bounds.expectedArms) {
      if (!byLower.has(arm.toLowerCase())) errs.push(`${prefix} ${fieldLabel} is missing arm "${arm}" (R78)`);
    }
    const validMats: Array<Record<string, Record<string, number>>> = [];
    let totalSamples = 0;
    for (const [key, { name, mat }] of byLower.entries()) {
      if (expectedLower.size && !expectedLower.has(key)) {
        errs.push(`${prefix} ${fieldLabel} has unknown arm "${name}" not in pilot arms (R78)`);
        continue;
      }
      const armRes = confusionKappa(mat, `${fieldLabel}["${name}"]`);
      if ('problem' in armRes) {
        errs.push(`${prefix} ${armRes.problem} (R78)`);
        continue;
      }
      const typedMat = mat as Record<string, Record<string, number>>;
      out.set(key, { name, mat: typedMat });
      validMats.push(typedMat);
      totalSamples += armRes.total_sample;
      const minArm = Math.max(bounds.requiredPerArmFloor, bounds.plannedPerArm.get(key) ?? 0);
      if (minArm > 0 && armRes.total_sample < minArm) {
        errs.push(`${prefix} ${fieldLabel}["${name}"] has ${armRes.total_sample} labelled outputs, below the ${minArm} arm floor (R78)`);
      }
      const armBar = bounds.plannedPerArmKappa.get(key) ?? MIN_KAPPA;
      if (armRes.kappa < armBar - KAPPA_EPS) {
        errs.push(`${prefix} ${fieldLabel}["${name}"] has kappa ${armRes.kappa.toFixed(3)}, below its ${armBar} arm bar (R78)`);
      }
    }
    const summed = validMats.length ? sumConfusionMatrices(validMats) : null;
    if (summed !== null) {
      const pooledRes = confusionKappa(summed, fieldLabel);
      if ('problem' in pooledRes) errs.push(`${prefix} ${pooledRes.problem} (R78)`);
      else {
        if (pooledRes.total_sample < bounds.requiredTotal) {
          errs.push(`${prefix} ${fieldLabel} has ${pooledRes.total_sample} labelled outputs, below the required ${bounds.requiredTotal} (R78)`);
        }
        if (pooledRes.kappa < bounds.requiredRawKappa - KAPPA_EPS) {
          errs.push(`${prefix} pooled kappa ${pooledRes.kappa.toFixed(3)} from ${fieldLabel} is below ${bounds.requiredRawKappa} (R78)`);
        }
      }
    }
    return { armMats: out, summed, totalSamples, problems: errs };
  };

  const reconcileArmByArmFpFn = (
    fpRes: ParsedParityBlock,
    armMats: ReadonlyMap<string, { name: string; mat: Record<string, Record<string, number>> }>,
    sourceLabel: string,
    fpBlockLabel = 'per_arm_fp_fn',
  ): string[] => {
    const errs: string[] = [];
    for (const [key, { name, mat }] of armMats.entries()) {
      const m = fpRes.armMetrics.get(key);
      if (!m) continue;
      errs.push(...reconcileFpFnWithMatrix(
        { totalSamples: m.tp + m.fp + m.tn + m.fn, sumTp: m.tp, sumFp: m.fp, sumTn: m.tn, sumFn: m.fn },
        mat,
        `${sourceLabel}["${name}"]`,
        prefix,
        `${fpBlockLabel}["${name}"]`,
      ));
    }
    if (!errs.length && armMats.size >= 2) {
      const labels = activeMatrixLabels([...armMats.values()].map(v => v.mat));
      if (labels.length === 2) {
        const [l0, l1] = labels as [string, string];
        const pairs = [...armMats.entries()]
          .map(([key, { mat }]) => ({ m: fpRes.armMetrics.get(key), mat }))
          .filter((x): x is { m: ArmFpFnMetrics; mat: Record<string, Record<string, number>> } => x.m !== undefined);
        const allOrient0 = pairs.every(({ m, mat }) =>
          m.tp === ownCell(mat, l0, l0) && m.fp === ownCell(mat, l0, l1) && m.fn === ownCell(mat, l1, l0) && m.tn === ownCell(mat, l1, l1));
        const allOrient1 = pairs.every(({ m, mat }) =>
          m.tp === ownCell(mat, l1, l1) && m.fp === ownCell(mat, l1, l0) && m.fn === ownCell(mat, l0, l1) && m.tn === ownCell(mat, l0, l0));
        if (!allOrient0 && !allOrient1) {
          errs.push(`${prefix} ${fpBlockLabel} uses inconsistent positive/negative label orientation across arms relative to ${sourceLabel} (R78)`);
        }
      }
    }
    return errs;
  };

  const checkMulticlassOneVsRestParity = (
    armMats: ReadonlyMap<string, { name: string; mat: Record<string, Record<string, number>> }>,
    labels: readonly string[],
    effectiveGap: number,
    sourceLabel: string,
  ): { missingDenomErrors: string[]; spreadErrors: string[] } => {
    const missingDenomErrors: string[] = [];
    const spreadErrors: string[] = [];
    for (const cls of labels) {
      const fprs: number[] = [];
      const fnrs: number[] = [];
      for (const { name, mat } of armMats.values()) {
        let tp = 0;
        let fp = 0;
        let fn = 0;
        let tn = 0;
        for (const [pred, row] of Object.entries(mat)) {
          for (const [actual, val] of Object.entries(row)) {
            if (pred === cls && actual === cls) tp += val;
            else if (pred === cls && actual !== cls) fp += val;
            else if (pred !== cls && actual === cls) fn += val;
            else tn += val;
          }
        }
        if (fp + tn === 0) {
          missingDenomErrors.push(`${prefix} ${sourceLabel}["${name}"] has 0 actual non-"${cls}" outputs, so class FPR cannot be compared across arms (R78)`);
        } else {
          fprs.push(fp / (fp + tn));
        }
        if (fn + tp === 0) {
          missingDenomErrors.push(`${prefix} ${sourceLabel}["${name}"] has 0 actual "${cls}" outputs, so class FNR cannot be compared across arms (R78)`);
        } else {
          fnrs.push(fn / (fn + tp));
        }
      }
      if (fprs.length >= 2) {
        const gap = Math.max(...fprs) - Math.min(...fprs);
        if (gap > effectiveGap + RATE_EPS) {
          spreadErrors.push(`${prefix} ${sourceLabel} class "${cls}" per-arm FPR spread ${(gap * 100).toFixed(1)} pp exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
        }
      }
      if (fnrs.length >= 2) {
        const gap = Math.max(...fnrs) - Math.min(...fnrs);
        if (gap > effectiveGap + RATE_EPS) {
          spreadErrors.push(`${prefix} ${sourceLabel} class "${cls}" per-arm FNR spread ${(gap * 100).toFixed(1)} pp exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
        }
      }
    }
    return { missingDenomErrors, spreadErrors };
  };

  const checkArmMatrixParity = (
    armMats: ReadonlyMap<string, { name: string; mat: Record<string, Record<string, number>> }>,
    effectiveGap: number,
    sourceLabel: string,
    isRescored: boolean,
  ): string[] => {
    const errs: string[] = [];
    if (armMats.size < 2) return errs;
    const classified = classifyArmMatrices(armMats);
    if (classified.kind === 'degenerate') {
      errs.push(`${prefix} ${sourceLabel} has only ${classified.labels.length} active label (${classified.labels.join(', ') || 'none'}), so per-arm FPR/FNR parity cannot be verified (R78)`);
    } else if (classified.kind === 'binary') {
      const p = parseFpFnBlock(classified.derived, bounds.expectedArms, bounds.plannedPerArm, bounds.plannedPerArmKappa, bounds.requiredPerArmFloor, sourceLabel, prefix);
      for (const err of p.problems) {
        if (err.includes('0 actual negatives') || err.includes('0 actual positives')) errs.push(err);
      }
      const tag = isRescored ? 'rescored per-arm' : 'per-arm';
      const still = isRescored ? 'still ' : '';
      if (p.fpGap !== null && p.fpGap > effectiveGap + RATE_EPS) {
        errs.push(`${prefix} ${tag} FPR spread ${(p.fpGap * 100).toFixed(1)} pp ${still}exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
      }
      if (p.fnGap !== null && p.fnGap > effectiveGap + RATE_EPS) {
        errs.push(`${prefix} ${tag} FNR spread ${(p.fnGap * 100).toFixed(1)} pp ${still}exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
      }
    } else {
      const mc = checkMulticlassOneVsRestParity(armMats, classified.labels, effectiveGap, sourceLabel);
      errs.push(...mc.missingDenomErrors, ...mc.spreadErrors);
    }
    return errs;
  };

  const checkPredictedMarginalsInvariance = (
    origMat: Record<string, Record<string, number>>,
    rescMat: Record<string, Record<string, number>>,
    rescLabel: string,
    origLabel: string,
  ): string[] => {
    const errs: string[] = [];
    const origPred = matrixPredictedTotals(origMat);
    const rescPred = matrixPredictedTotals(rescMat);
    const origTotal = [...origPred.values()].reduce((a, b) => a + b, 0);
    const rescTotal = [...rescPred.values()].reduce((a, b) => a + b, 0);
    if (rescTotal !== origTotal) {
      errs.push(`${prefix} ${rescLabel} has ${rescTotal} labelled outputs, not the original ${origLabel} count (${origTotal}) (R78)`);
      return errs;
    }
    const predKeys = new Set([...origPred.keys(), ...rescPred.keys()]);
    for (const pk of predKeys) {
      const o = origPred.get(pk) ?? 0;
      const r = rescPred.get(pk) ?? 0;
      if (r !== o) {
        errs.push(`${prefix} ${rescLabel} changed judge predicted total for "${pk}" (${o}->${r}); panel rescoring can change panel labels, never the judge's predictions (R78)`);
      }
    }
    return errs;
  };

  const checkRescoredConfusionMatrices = (
    origArmMats: ReadonlyMap<string, { name: string; mat: Record<string, Record<string, number>> }>,
    effectiveGap: number,
    sourceLabel: string,
  ): { armMats: Map<string, { name: string; mat: Record<string, Record<string, number>> }>; problems: string[] } => {
    const errs: string[] = [];
    const rescPac = parsePerArmConfusionBlock(ev.rescored_per_arm_confusion, 'rescored_per_arm_confusion');
    errs.push(...rescPac.problems);
    for (const [key, { name, mat: origMat }] of origArmMats.entries()) {
      const rescEntry = rescPac.armMats.get(key);
      if (!rescEntry) continue;
      errs.push(...checkPredictedMarginalsInvariance(origMat, rescEntry.mat, `rescored_per_arm_confusion["${name}"]`, sourceLabel));
    }
    errs.push(...checkArmMatrixParity(rescPac.armMats, effectiveGap, 'rescored_per_arm_confusion', true));
    return { armMats: rescPac.armMats, problems: errs };
  };

  const reconcileRescoredFpFnWithMats = (
    rescoreFp: ParsedParityBlock,
    rescArmMats: ReadonlyMap<string, { name: string; mat: Record<string, Record<string, number>> }>,
    matLabel: string,
  ): string[] => {
    if (!rescArmMats.size) return [];
    const labels = activeMatrixLabels([...rescArmMats.values()].map(v => v.mat));
    if (labels.length > 2) {
      return [`${prefix} binary rescored_per_arm_fp_fn cannot summarize multi-class (${labels.length}-class) ${matLabel} (R78)`];
    }
    return reconcileArmByArmFpFn(rescoreFp, rescArmMats, matLabel, 'rescored_per_arm_fp_fn');
  };

  const checkMatrixParityAndRescore = (
    armMats: ReadonlyMap<string, { name: string; mat: Record<string, Record<string, number>> }>,
    sourceLabel: string,
    opts: { allowRescoreFromStrata?: boolean; rescoredStrataMats?: ReadonlyMap<string, { name: string; mat: Record<string, Record<string, number>> }> } = {},
  ): void => {
    const classified = classifyArmMatrices(armMats);
    if (classified.kind === 'binary') {
      if (
        (ev.rescored_per_arm_confusion !== undefined || opts.allowRescoreFromStrata === true)
        && ev.rescored_per_arm_fp_fn === undefined
      ) {
        const { effectiveGap, problems: gapErrs } = resolveEffectiveGap(declaredMaxGap, bounds.maxFpFnGap, prefix);
        problems.push(...gapErrs);
        const origParity = parseFpFnBlock(classified.derived, bounds.expectedArms, bounds.plannedPerArm, bounds.plannedPerArmKappa, bounds.requiredPerArmFloor, sourceLabel, prefix);
        for (const err of origParity.problems) {
          if (err.includes('0 actual negatives') || err.includes('0 actual positives')) problems.push(err);
        }
        if (ev.skewed_strata_rescored !== true) {
          if (ev.rescored_per_arm_confusion !== undefined) {
            problems.push(`${prefix} supplies rescored_per_arm_confusion without skewed_strata_rescored=true (R78)`);
          }
          if (origParity.fpGap !== null && origParity.fpGap > effectiveGap + RATE_EPS) {
            problems.push(`${prefix} per-arm FPR spread ${(origParity.fpGap * 100).toFixed(1)} pp exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
          }
          if (origParity.fnGap !== null && origParity.fnGap > effectiveGap + RATE_EPS) {
            problems.push(`${prefix} per-arm FNR spread ${(origParity.fnGap * 100).toFixed(1)} pp exceeds the ${(effectiveGap * 100).toFixed(1)} pp parity bound (R78)`);
          }
        } else if (typeof ev.skewed_strata_rescore_note !== 'string' || !present(ev.skewed_strata_rescore_note)) {
          problems.push(`${prefix} sets skewed_strata_rescored=true without skewed_strata_rescore_note documenting the panel rescore (R78)`);
        }
        if (ev.rescored_per_arm_confusion !== undefined) {
          const rescConf = checkRescoredConfusionMatrices(armMats, effectiveGap, sourceLabel);
          problems.push(...rescConf.problems);
          if (opts.rescoredStrataMats?.size) {
            for (const [key, { name, mat }] of rescConf.armMats.entries()) {
              const sm = opts.rescoredStrataMats.get(key);
              if (sm && !confusionMatricesEqual(mat, sm.mat)) {
                problems.push(`${prefix} rescored_per_arm_confusion["${name}"] does not match rescored_strata["${sm.name}"] (R78)`);
              }
            }
          }
        }
        return;
      }
      const derivedParity = perArmFpFnProblems(
        classified.derived,
        bounds,
        declaredMaxGap,
        ev.skewed_strata_rescored,
        ev.skewed_strata_rescore_note,
        ev.rescored_per_arm_fp_fn,
        prefix,
        sourceLabel,
        { ambiguousOrientation: classified.ambiguousOrientation, allowMissingRescoreFpFn: opts.allowRescoreFromStrata === true },
      );
      const existing = new Set(problems);
      for (const p of derivedParity.problems) {
        const isDupArmErr = p.includes(sourceLabel) && (
          p.includes('arm floor') || p.includes('arm bar') || p.includes('is missing arm') || p.includes('has unknown arm')
        );
        if (!existing.has(p) && !isDupArmErr) problems.push(p);
      }
      if (ev.rescored_per_arm_confusion !== undefined) {
        const { effectiveGap } = resolveEffectiveGap(declaredMaxGap, bounds.maxFpFnGap, prefix);
        const rescConf = checkRescoredConfusionMatrices(armMats, effectiveGap, sourceLabel);
        problems.push(...rescConf.problems);
        if (derivedParity.rescoreParsed) {
          problems.push(...reconcileRescoredFpFnWithMats(derivedParity.rescoreParsed, rescConf.armMats, 'rescored_per_arm_confusion'));
        }
        if (opts.rescoredStrataMats?.size) {
          for (const [key, { name, mat }] of rescConf.armMats.entries()) {
            const sm = opts.rescoredStrataMats.get(key);
            if (sm && !confusionMatricesEqual(mat, sm.mat)) {
              problems.push(`${prefix} rescored_per_arm_confusion["${name}"] does not match rescored_strata["${sm.name}"] (R78)`);
            }
          }
        }
      }
      if (derivedParity.rescoreParsed && opts.rescoredStrataMats?.size) {
        problems.push(...reconcileRescoredFpFnWithMats(derivedParity.rescoreParsed, opts.rescoredStrataMats, 'rescored_strata'));
      }
      return;
    }

    const { effectiveGap, problems: gapErrs } = resolveEffectiveGap(declaredMaxGap, bounds.maxFpFnGap, prefix);
    problems.push(...gapErrs);
    if (classified.kind === 'degenerate') {
      problems.push(`${prefix} ${sourceLabel} has only ${classified.labels.length} active label (${classified.labels.join(', ') || 'none'}), so per-arm FPR/FNR parity cannot be verified (R78)`);
    } else {
      const mc = checkMulticlassOneVsRestParity(armMats, classified.labels, effectiveGap, sourceLabel);
      problems.push(...mc.missingDenomErrors);
      if (ev.skewed_strata_rescored !== true) problems.push(...mc.spreadErrors);
    }

    if (ev.rescored_per_arm_fp_fn !== undefined) {
      problems.push(`${prefix} ${sourceLabel} is non-binary and cannot be rescored with binary rescored_per_arm_fp_fn; supply rescored_per_arm_confusion (or rescored_strata when stratified) (R78)`);
    }
    if (ev.skewed_strata_rescored === true || ev.rescored_per_arm_confusion !== undefined) {
      if (ev.skewed_strata_rescored !== true) {
        problems.push(`${prefix} supplies rescored_per_arm_confusion without skewed_strata_rescored=true (R78)`);
      } else if (typeof ev.skewed_strata_rescore_note !== 'string' || !present(ev.skewed_strata_rescore_note)) {
        problems.push(`${prefix} sets skewed_strata_rescored=true without skewed_strata_rescore_note documenting the panel rescore (R78)`);
      }
      if (ev.rescored_per_arm_confusion === undefined) {
        if (ev.rescored_per_arm_fp_fn === undefined && opts.allowRescoreFromStrata !== true) {
          problems.push(`${prefix} sets skewed_strata_rescored=true without rescored_per_arm_confusion proving post-rescore parity (R78)`);
        }
      } else {
        const rescConf = checkRescoredConfusionMatrices(armMats, effectiveGap, sourceLabel);
        problems.push(...rescConf.problems);
        if (opts.rescoredStrataMats?.size) {
          for (const [key, { name, mat }] of rescConf.armMats.entries()) {
            const sm = opts.rescoredStrataMats.get(key);
            if (sm && !confusionMatricesEqual(mat, sm.mat)) {
              problems.push(`${prefix} rescored_per_arm_confusion["${name}"] does not match rescored_strata["${sm.name}"] (R78)`);
            }
          }
        }
      }
    }
  };

  const effectiveCantTellCap = (() => {
    let cap = Math.min(MAX_CANT_TELL_FRACTION, bounds.maxCantTellFraction);
    if (isRate(ev.max_cant_tell_fraction) && ev.max_cant_tell_fraction <= MAX_CANT_TELL_FRACTION + RATE_EPS) {
      cap = Math.min(cap, ev.max_cant_tell_fraction);
    }
    return cap;
  })();

  const reconcileCantTellCounts = (labelledTotal: number): void => {
    const droppedRaw = ev.cant_tell_count !== undefined ? ev.cant_tell_count : ev.dropped_count;
    const droppedName = ev.cant_tell_count !== undefined ? 'cant_tell_count' : 'dropped_count';
    if (ev.cant_tell_count !== undefined && ev.dropped_count !== undefined && ev.cant_tell_count !== ev.dropped_count) {
      problems.push(`${prefix} cant_tell_count (${String(ev.cant_tell_count)}) disagrees with dropped_count (${String(ev.dropped_count)}) (R138)`);
    }
    if (droppedRaw !== undefined) {
      if (!isFiniteNumber(droppedRaw) || !Number.isInteger(droppedRaw) || droppedRaw < 0) {
        problems.push(`${prefix} ${droppedName} must be a non-negative integer (R138)`);
      } else if (labelledTotal > 0) {
        const expectedFrac = droppedRaw / (labelledTotal + droppedRaw);
        if (expectedFrac > effectiveCantTellCap + RATE_EPS) {
          problems.push(`${prefix} exact count-derived "can't tell" fraction ${(expectedFrac * 100).toFixed(2)}% (${droppedRaw}/${labelledTotal + droppedRaw}) exceeds the ${(effectiveCantTellCap * 100).toFixed(1)}% calibration ceiling (R138)`);
        }
        if (isRate(ev.cant_tell_fraction) && Math.abs(expectedFrac - ev.cant_tell_fraction) > 0.005) {
          problems.push(`${prefix} cant_tell_fraction (${(ev.cant_tell_fraction * 100).toFixed(1)}%) does not match ${droppedName}/(labelled+${droppedName}) = ${(expectedFrac * 100).toFixed(1)}% (R138)`);
        }
      }
    }
    if (ev.total_presented !== undefined) {
      if (!isFiniteNumber(ev.total_presented) || !Number.isInteger(ev.total_presented) || ev.total_presented <= 0) {
        problems.push(`${prefix} total_presented must be a positive integer (R138)`);
      } else if (labelledTotal > 0) {
        if (ev.total_presented < labelledTotal) {
          problems.push(`${prefix} total_presented (${ev.total_presented}) is smaller than labelled outputs (${labelledTotal}) (R138)`);
        } else {
          const impliedDropped = ev.total_presented - labelledTotal;
          if (isFiniteNumber(droppedRaw) && Number.isInteger(droppedRaw) && droppedRaw >= 0 && impliedDropped !== droppedRaw) {
            problems.push(`${prefix} total_presented - labelled (${impliedDropped}) does not match ${droppedName} (${droppedRaw}) (R138)`);
          }
          const expectedFrac = impliedDropped / ev.total_presented;
          if (expectedFrac > effectiveCantTellCap + RATE_EPS && !(isFiniteNumber(droppedRaw) && Number.isInteger(droppedRaw) && droppedRaw === impliedDropped)) {
            problems.push(`${prefix} exact count-derived "can't tell" fraction ${(expectedFrac * 100).toFixed(2)}% (${impliedDropped}/${ev.total_presented}) exceeds the ${(effectiveCantTellCap * 100).toFixed(1)}% calibration ceiling (R138)`);
          }
          if (isRate(ev.cant_tell_fraction) && Math.abs(expectedFrac - ev.cant_tell_fraction) > 0.005) {
            problems.push(`${prefix} cant_tell_fraction (${(ev.cant_tell_fraction * 100).toFixed(1)}%) does not match (total_presented - labelled)/total_presented = ${(expectedFrac * 100).toFixed(1)}% (R138)`);
          }
        }
      }
    }
  };

  const parseStrataBlock = (rawStrata: unknown, fieldLabel: string): {
    strataArr: StratifiedStratum[];
    summedMat: Record<string, Record<string, number>> | null;
    totalSample: number;
    armMats: Map<string, { name: string; mat: Record<string, Record<string, number>> }>;
    problems: string[];
  } => {
    const errs: string[] = [];
    const armMats = new Map<string, { name: string; mat: Record<string, Record<string, number>> }>();
    const strataArr = Array.isArray(rawStrata) ? (rawStrata as StratifiedStratum[]) : [];
    const res = ipwKappa(strataArr);
    if ('problem' in res) {
      errs.push(`${prefix} has invalid ${fieldLabel}: ${res.problem} (R78)`);
      return { strataArr, summedMat: null, totalSample: 0, armMats, problems: errs };
    }
    if (res.total_sample < bounds.requiredTotal) {
      errs.push(`${prefix} ${fieldLabel} has ${res.total_sample} labelled outputs, below the required ${bounds.requiredTotal} (R78)`);
    }
    if (res.raw_kappa < bounds.requiredRawKappa - KAPPA_EPS) {
      errs.push(`${prefix} ${fieldLabel} has raw sample kappa ${res.raw_kappa.toFixed(3)}, below ${bounds.requiredRawKappa} (R78)`);
    }
    if (res.ipw_kappa < bounds.requiredIpwKappa - KAPPA_EPS) {
      errs.push(`${prefix} ${fieldLabel} has IPW population kappa ${res.ipw_kappa.toFixed(3)}, below ${bounds.requiredIpwKappa} (R78)`);
    }
    const summedMat = sumConfusionMatrices(strataArr.map(s => s.confusion));
    const anyArmTag = strataArr.some(s => s.arm !== undefined);
    const needArmTags = bounds.expectedArms.length >= 2 || bounds.hasPerArmIpwBars;
    if (needArmTags && !anyArmTag) {
      errs.push(`${prefix} ${fieldLabel} must tag every stratum with its "arm" to verify per-arm IPW kappa bars and per-arm floors (R78)`);
    } else if (anyArmTag) {
      const allArmTag = strataArr.every(s => typeof s.arm === 'string' && present(s.arm));
      if (!allArmTag) {
        errs.push(`${prefix} ${fieldLabel} mixes arm-tagged and untagged entries; either tag every stratum with its arm or omit arm on all strata (R78)`);
      } else {
        const byArm = new Map<string, { name: string; list: StratifiedStratum[] }>();
        for (const s of strataArr) {
          if (FORBIDDEN_KEYS.has(s.arm!)) {
            errs.push(`${prefix} ${fieldLabel} uses forbidden reserved arm key "${s.arm}" (R78)`);
            continue;
          }
          const key = s.arm!.toLowerCase();
          const entry = byArm.get(key) ?? { name: s.arm!, list: [] };
          entry.list.push(s);
          byArm.set(key, entry);
        }
        const expectedLower = new Set(bounds.expectedArms.map(a => a.toLowerCase()));
        for (const arm of bounds.expectedArms) {
          if (!byArm.has(arm.toLowerCase())) errs.push(`${prefix} arm-tagged ${fieldLabel} is missing arm "${arm}" (R78)`);
        }
        for (const [key, { name, list }] of byArm.entries()) {
          if (expectedLower.size && !expectedLower.has(key)) {
            errs.push(`${prefix} arm-tagged ${fieldLabel} has unknown arm "${name}" not in pilot arms (R78)`);
            continue;
          }
          const armRes = ipwKappa(list);
          if ('problem' in armRes) {
            errs.push(`${prefix} ${fieldLabel} for arm "${name}" is invalid: ${armRes.problem} (R78)`);
          } else {
            armMats.set(key, { name, mat: sumConfusionMatrices(list.map(s => s.confusion)) });
            const minArm = Math.max(bounds.requiredPerArmFloor, bounds.plannedPerArm.get(key) ?? 0);
            if (minArm > 0 && armRes.total_sample < minArm) {
              errs.push(`${prefix} ${fieldLabel} for arm "${name}" has ${armRes.total_sample} labelled outputs, below the ${minArm} arm floor (R78)`);
            }
            const armRawBar = bounds.plannedPerArmKappa.get(key) ?? MIN_KAPPA;
            const armIpwBar = bounds.plannedPerArmIpwKappa.get(key) ?? bounds.requiredIpwKappa;
            if (armRes.raw_kappa < armRawBar - KAPPA_EPS) {
              errs.push(`${prefix} ${fieldLabel} for arm "${name}" has raw kappa ${armRes.raw_kappa.toFixed(3)}, below its ${armRawBar} bar (R78)`);
            }
            if (armRes.ipw_kappa < armIpwBar - KAPPA_EPS) {
              errs.push(`${prefix} ${fieldLabel} for arm "${name}" has IPW kappa ${armRes.ipw_kappa.toFixed(3)}, below its ${armIpwBar} bar (R78)`);
            }
          }
        }
      }
    } else if (bounds.expectedArms.length === 1) {
      const singleArm = bounds.expectedArms[0]!;
      const key = singleArm.toLowerCase();
      armMats.set(key, { name: singleArm, mat: summedMat });
      const minArm = Math.max(bounds.requiredPerArmFloor, bounds.plannedPerArm.get(key) ?? 0);
      if (minArm > 0 && res.total_sample < minArm) {
        errs.push(`${prefix} ${fieldLabel} for arm "${singleArm}" has ${res.total_sample} labelled outputs, below the ${minArm} arm floor (R78)`);
      }
      const armRawBar = bounds.plannedPerArmKappa.get(key) ?? MIN_KAPPA;
      const armIpwBar = bounds.plannedPerArmIpwKappa.get(key) ?? bounds.requiredIpwKappa;
      if (res.raw_kappa < armRawBar - KAPPA_EPS) {
        errs.push(`${prefix} ${fieldLabel} for arm "${singleArm}" has raw kappa ${res.raw_kappa.toFixed(3)}, below its ${armRawBar} bar (R78)`);
      }
      if (res.ipw_kappa < armIpwBar - KAPPA_EPS) {
        errs.push(`${prefix} ${fieldLabel} for arm "${singleArm}" has IPW kappa ${res.ipw_kappa.toFixed(3)}, below its ${armIpwBar} bar (R78)`);
      }
    }
    return { strataArr, summedMat, totalSample: res.total_sample, armMats, problems: errs };
  };

  if (isStratified || ev.strata !== undefined) {
    let origStrata: ReturnType<typeof parseStrataBlock> | null = null;
    if (ev.strata === undefined) {
      problems.push(`${prefix} uses stratified sampling and must supply strata (not pooled confusion alone) to verify IPW population kappa (R78)`);
    } else {
      origStrata = parseStrataBlock(ev.strata, 'strata');
      problems.push(...origStrata.problems);
    }
    const summedStrataMat = origStrata?.summedMat ?? null;
    const strataTotalSample = origStrata?.totalSample ?? 0;
    const armStrataMats = origStrata?.armMats ?? new Map<string, { name: string; mat: Record<string, Record<string, number>> }>();

    // Stratified rescores MUST supply rescored_strata so overall and per-arm IPW population kappa are recomputed on the final labels.
    let rescoredStrata: ReturnType<typeof parseStrataBlock> | null = null;
    if (ev.rescored_strata !== undefined && ev.skewed_strata_rescored !== true) {
      problems.push(`${prefix} supplies rescored_strata without skewed_strata_rescored=true (R78)`);
    }
    if (ev.skewed_strata_rescored === true) {
      if (ev.rescored_strata === undefined) {
        problems.push(`${prefix} sets skewed_strata_rescored=true on stratified evidence without rescored_strata proving post-rescore IPW population kappa (R78)`);
      } else {
        rescoredStrata = parseStrataBlock(ev.rescored_strata, 'rescored_strata');
        problems.push(...rescoredStrata.problems);
        if (origStrata && origStrata.summedMat !== null && rescoredStrata.summedMat !== null) {
          const stratumKey = (s: StratifiedStratum) => `${(s.arm ?? '').trim().toLowerCase()}\0${(s.name ?? '').trim().toLowerCase()}`;
          const stratumLabel = (s: StratifiedStratum) => (s.arm ? `${s.arm}/${s.name}` : s.name);
          const origByKey = new Map<string, StratifiedStratum>();
          for (const s of origStrata.strataArr) {
            const k = stratumKey(s);
            if (origByKey.has(k)) problems.push(`${prefix} strata has duplicate stratum "${stratumLabel(s)}" (R78)`);
            else origByKey.set(k, s);
          }
          const rescByKey = new Map<string, StratifiedStratum>();
          for (const s of rescoredStrata.strataArr) {
            const k = stratumKey(s);
            if (rescByKey.has(k)) problems.push(`${prefix} rescored_strata has duplicate stratum "${stratumLabel(s)}" (R78)`);
            else rescByKey.set(k, s);
          }
          for (const [k, o] of origByKey.entries()) {
            const r = rescByKey.get(k);
            if (!r) {
              problems.push(`${prefix} rescored_strata is missing original stratum "${stratumLabel(o)}" (R78)`);
              continue;
            }
            if (r.population_n !== o.population_n) {
              problems.push(`${prefix} rescored_strata["${stratumLabel(o)}"] changed population_n (${o.population_n}->${r.population_n}); panel rescoring cannot change stratum population weights (R78)`);
            }
            if (r.sample_n !== o.sample_n) {
              problems.push(`${prefix} rescored_strata["${stratumLabel(o)}"] changed sample_n (${o.sample_n}->${r.sample_n}) (R78)`);
            }
            problems.push(...checkPredictedMarginalsInvariance(o.confusion, r.confusion, `rescored_strata["${stratumLabel(o)}"]`, `strata["${stratumLabel(o)}"]`));
          }
          for (const [k, r] of rescByKey.entries()) {
            if (!origByKey.has(k)) {
              problems.push(`${prefix} rescored_strata adds unknown stratum "${stratumLabel(r)}" not in original strata (R78)`);
            }
          }
        }
        if (rescoredStrata.armMats.size) {
          const { effectiveGap } = resolveEffectiveGap(declaredMaxGap, bounds.maxFpFnGap, prefix);
          problems.push(...checkArmMatrixParity(rescoredStrata.armMats, effectiveGap, 'rescored_strata', true));
        }
      }
    }

    if (ev.confusion !== undefined) {
      const confRes = confusionKappa(ev.confusion, 'confusion');
      if ('problem' in confRes) problems.push(`${prefix} has invalid confusion matrix: ${confRes.problem} (R78)`);
      else if (summedStrataMat !== null && !confusionMatricesEqual(ev.confusion as Record<string, Record<string, number>>, summedStrataMat)) {
        problems.push(`${prefix} confusion matrix does not match the cell-by-cell sum of strata confusion matrices (R78)`);
      }
    }

    let pac: ReturnType<typeof parsePerArmConfusionBlock> | null = null;
    if (ev.per_arm_confusion !== undefined) {
      pac = parsePerArmConfusionBlock(ev.per_arm_confusion);
      problems.push(...pac.problems);
      if (pac.armMats.size) {
        for (const [key, { name, mat }] of pac.armMats.entries()) {
          const sm = armStrataMats.get(key);
          if (sm && !confusionMatricesEqual(mat, sm.mat)) {
            problems.push(`${prefix} per_arm_confusion["${name}"] does not match arm-tagged strata["${sm.name}"] (R78)`);
          }
        }
      }
      if (summedStrataMat !== null && pac.summed !== null && !confusionMatricesEqual(pac.summed, summedStrataMat)) {
        problems.push(`${prefix} per_arm_confusion sum does not match the cell-by-cell sum of strata confusion matrices (R78)`);
      }
    }

    const matrixSource = pac?.armMats.size ? pac.armMats : armStrataMats;
    const matrixSourceLabel = pac?.armMats.size ? 'per_arm_confusion' : 'strata';
    const matrixLabels = matrixSource.size ? activeMatrixLabels([...matrixSource.values()].map(v => v.mat)) : [];
    const isMatrixMulticlass = matrixLabels.length > 2;

    let stratFpTotal = 0;
    if (ev.per_arm_fp_fn !== undefined) {
      if (isMatrixMulticlass) {
        problems.push(`${prefix} binary per_arm_fp_fn cannot summarize multi-class (${matrixLabels.length}-class) ${matrixSourceLabel}; omit per_arm_fp_fn so one-vs-rest parity is verified on the confusion matrices (R78)`);
        checkMatrixParityAndRescore(matrixSource, matrixSourceLabel, { allowRescoreFromStrata: rescoredStrata !== null, rescoredStrataMats: rescoredStrata?.armMats });
      } else {
        const fpRes = perArmFpFnProblems(
          ev.per_arm_fp_fn,
          bounds,
          declaredMaxGap,
          ev.skewed_strata_rescored,
          ev.skewed_strata_rescore_note,
          ev.rescored_per_arm_fp_fn,
          prefix,
          'per_arm_fp_fn',
          { allowMissingRescoreFpFn: rescoredStrata !== null },
        );
        stratFpTotal = fpRes.totalSamples;
        problems.push(...fpRes.problems);
        if (armStrataMats.size) problems.push(...reconcileArmByArmFpFn(fpRes, armStrataMats, 'arm-tagged strata'));
        if (summedStrataMat !== null) problems.push(...reconcileFpFnWithMatrix(fpRes, summedStrataMat, 'strata', prefix));
        if (pac?.armMats.size) problems.push(...reconcileArmByArmFpFn(fpRes, pac.armMats, 'per_arm_confusion'));
        if (fpRes.rescoreParsed && rescoredStrata?.armMats.size) {
          problems.push(...reconcileRescoredFpFnWithMats(fpRes.rescoreParsed, rescoredStrata.armMats, 'rescored_strata'));
        }
        if (ev.rescored_per_arm_confusion !== undefined) {
          if (ev.skewed_strata_rescored !== true) {
            problems.push(`${prefix} supplies rescored_per_arm_confusion without skewed_strata_rescored=true (R78)`);
          } else if (matrixSource.size) {
            const { effectiveGap } = resolveEffectiveGap(declaredMaxGap, bounds.maxFpFnGap, prefix);
            const rescConf = checkRescoredConfusionMatrices(matrixSource, effectiveGap, matrixSourceLabel);
            problems.push(...rescConf.problems);
            if (fpRes.rescoreParsed) {
              problems.push(...reconcileRescoredFpFnWithMats(fpRes.rescoreParsed, rescConf.armMats, 'rescored_per_arm_confusion'));
            }
            if (rescoredStrata?.armMats.size) {
              for (const [key, { name, mat }] of rescConf.armMats.entries()) {
                const sm = rescoredStrata.armMats.get(key);
                if (sm && !confusionMatricesEqual(mat, sm.mat)) {
                  problems.push(`${prefix} rescored_per_arm_confusion["${name}"] does not match rescored_strata["${sm.name}"] (R78)`);
                }
              }
            }
          } else {
            problems.push(`${prefix} cannot validate rescored_per_arm_confusion without a per_arm_confusion or arm-tagged strata baseline (R78)`);
          }
        }
      }
    } else if (matrixSource.size) {
      checkMatrixParityAndRescore(matrixSource, matrixSourceLabel, { allowRescoreFromStrata: rescoredStrata !== null, rescoredStrataMats: rescoredStrata?.armMats });
    } else if (ev.strata === undefined) {
      problems.push(`${prefix} is missing per_arm_fp_fn or per_arm_confusion per-arm counts (R78)`);
    }

    reconcileCantTellCounts(strataTotalSample || pac?.totalSamples || stratFpTotal || 0);
    return problems;
  }

  if (ev.rescored_strata !== undefined) {
    problems.push(`${prefix} supplies rescored_strata without a stratified strata baseline (R78)`);
  }

  // Unstratified calibration: require per-arm attribution via per_arm_fp_fn or per_arm_confusion so a pooled matrix cannot hide a 0-output, low-kappa, or FP/FN-skewed arm.
  const hasPerArmFpFn = ev.per_arm_fp_fn !== undefined;
  const hasPerArmConfusion = ev.per_arm_confusion !== undefined;
  if (!hasPerArmFpFn && !hasPerArmConfusion) {
    problems.push(`${prefix} must attribute calibration counts to each planned arm via per_arm_fp_fn or per_arm_confusion (pooled confusion alone cannot verify per-arm floors or per-arm kappa) (R78)`);
  }

  let pac: ReturnType<typeof parsePerArmConfusionBlock> | null = null;
  let summedArmConfMat: Record<string, Record<string, number>> | null = null;
  let pacTotalSamples = 0;
  if (hasPerArmConfusion) {
    pac = parsePerArmConfusionBlock(ev.per_arm_confusion);
    problems.push(...pac.problems);
    summedArmConfMat = pac.summed;
    pacTotalSamples = pac.totalSamples;
  }
  const pacLabels = pac?.armMats.size ? activeMatrixLabels([...pac.armMats.values()].map(v => v.mat)) : [];
  const isPacMulticlass = pacLabels.length > 2;

  let fpRes: (ParsedParityBlock & { rescoreParsed: ParsedParityBlock | null }) | null = null;
  if (hasPerArmFpFn) {
    if (isPacMulticlass) {
      problems.push(`${prefix} binary per_arm_fp_fn cannot summarize multi-class (${pacLabels.length}-class) per_arm_confusion; omit per_arm_fp_fn so one-vs-rest parity is verified on per_arm_confusion (R78)`);
      checkMatrixParityAndRescore(pac!.armMats, 'per_arm_confusion');
    } else {
      fpRes = perArmFpFnProblems(
        ev.per_arm_fp_fn,
        bounds,
        declaredMaxGap,
        ev.skewed_strata_rescored,
        ev.skewed_strata_rescore_note,
        ev.rescored_per_arm_fp_fn,
        prefix,
      );
      problems.push(...fpRes.problems);
      if (fpRes.totalSamples > 0) {
        if (fpRes.totalSamples < bounds.requiredTotal) {
          problems.push(`${prefix} per_arm_fp_fn has ${fpRes.totalSamples} labelled outputs, below the required ${bounds.requiredTotal} (R78)`);
        }
        const pooledFromFp = confusionKappa(
          { pass: { pass: fpRes.sumTp, fail: fpRes.sumFp }, fail: { pass: fpRes.sumFn, fail: fpRes.sumTn } },
          'per_arm_fp_fn',
        );
        if ('problem' in pooledFromFp) problems.push(`${prefix} ${pooledFromFp.problem} (R78)`);
        else if (pooledFromFp.kappa < bounds.requiredRawKappa - KAPPA_EPS) {
          problems.push(`${prefix} pooled kappa ${pooledFromFp.kappa.toFixed(3)} from per_arm_fp_fn is below ${bounds.requiredRawKappa} (R78)`);
        }
      }
      if (ev.rescored_per_arm_confusion !== undefined && !hasPerArmConfusion) {
        if (ev.skewed_strata_rescored !== true) {
          problems.push(`${prefix} supplies rescored_per_arm_confusion without skewed_strata_rescored=true (R78)`);
        }
        problems.push(`${prefix} cannot validate rescored_per_arm_confusion without a per_arm_confusion baseline (R78)`);
      }
      if (pac) {
        if (pac.armMats.size) problems.push(...reconcileArmByArmFpFn(fpRes, pac.armMats, 'per_arm_confusion'));
        if (summedArmConfMat !== null) problems.push(...reconcileFpFnWithMatrix(fpRes, summedArmConfMat, 'per_arm_confusion', prefix));
        if (ev.rescored_per_arm_confusion !== undefined) {
          if (ev.skewed_strata_rescored !== true) {
            problems.push(`${prefix} supplies rescored_per_arm_confusion without skewed_strata_rescored=true (R78)`);
          } else if (pac.armMats.size) {
            const { effectiveGap } = resolveEffectiveGap(declaredMaxGap, bounds.maxFpFnGap, prefix);
            const rescConf = checkRescoredConfusionMatrices(pac.armMats, effectiveGap, 'per_arm_confusion');
            problems.push(...rescConf.problems);
            if (fpRes.rescoreParsed) {
              problems.push(...reconcileRescoredFpFnWithMats(fpRes.rescoreParsed, rescConf.armMats, 'rescored_per_arm_confusion'));
            }
          }
        }
      }
    }
  } else if (pac?.armMats.size) {
    checkMatrixParityAndRescore(pac.armMats, 'per_arm_confusion');
  }

  let confusionTotalSamples = 0;
  if (ev.confusion !== undefined) {
    const res = confusionKappa(ev.confusion, 'confusion');
    if ('problem' in res) {
      problems.push(`${prefix} has invalid confusion matrix: ${res.problem} (R78)`);
    } else {
      confusionTotalSamples = res.total_sample;
      if (res.total_sample < bounds.requiredTotal) {
        problems.push(`${prefix} has ${res.total_sample} labelled outputs, below the required ${bounds.requiredTotal} (R78)`);
      }
      if (res.kappa < bounds.requiredRawKappa - KAPPA_EPS) {
        problems.push(`${prefix} has raw sample kappa ${res.kappa.toFixed(3)}, below ${bounds.requiredRawKappa} (R78)`);
      }
      const mat = ev.confusion as Record<string, Record<string, number>>;
      const confLabels = activeMatrixLabels([mat]);
      if (fpRes !== null) {
        if (confLabels.length > 2) {
          problems.push(`${prefix} binary per_arm_fp_fn cannot summarize multi-class (${confLabels.length}-class) confusion (R78)`);
        } else {
          problems.push(...reconcileFpFnWithMatrix(fpRes, mat, 'confusion', prefix));
        }
      }
      if (summedArmConfMat !== null && !confusionMatricesEqual(mat, summedArmConfMat)) {
        problems.push(`${prefix} confusion matrix does not match the cell-by-cell sum of per_arm_confusion matrices (R78)`);
      }
    }
  }
  reconcileCantTellCounts(fpRes?.totalSamples || pacTotalSamples || confusionTotalSamples);
  return problems;
}
/** The first Markdown table in the lines: rows keyed by lowercased header cell. */
function table(lines: string[]): Array<Map<string, string>> {
  const start = lines.findIndex(line => line.trim().startsWith('|'));
  if (start < 0) return [];
  const block: string[] = [];
  for (const line of lines.slice(start)) {
    if (!line.trim().startsWith('|')) break;
    block.push(line);
  }
  const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim().replace(/\*\*/g, ''));
  const header = cells(block[0]!).map(c => c.toLowerCase());
  return block.slice(1).filter(line => !/^\|?[\s:|-]+$/.test(line.trim())).map(line => new Map(cells(line).map((c, i) => [header[i] ?? '', c])));
}

const PAIRING_COLUMNS = ['judge pairing', 'model-family/judge pairing', 'family/judge pairing'];
const PAIRING_JUDGE_COLUMNS = ['judge model', 'judge'];
const PAIRING_PANEL_COLUMNS = ['panel families', 'calibration panel'];
const IPW_COLUMNS = ['ipw kappa bar', 'ipw population kappa', 'ipw population kappa bar', 'ipw kappa'];
const STRATIFIED_NEGATION = /\b(?:unstratified|non[- ]stratified|not\s+stratif\w*|(?:do|does|did|will|would)\s+not\s+(?:use|apply|do|run)\s+(?:stratif\w*|strat(?:a|um)|over[- ]?sampl\w*|ipw\b)|don['’]?t\s+(?:use|apply)\s+(?:stratif\w*|strat(?:a|um)|over[- ]?sampl\w*|ipw\b)|no\s+(?:stratif\w*|strat(?:a|um)|over[- ]?sampl\w*|ipw\b)|without\s+(?:stratif\w*|strat(?:a|um)|over[- ]?sampl\w*|ipw\b)|never\s+(?:saw|used|applied)\s+(?:stratif\w*|over[- ]?sampl\w*|ipw\b)|reject(?:ed|ing)?\s+(?:stratif\w*|over[- ]?sampl\w*)|skip(?:ped|ping)?\s+(?:stratif\w*|over[- ]?sampl\w*)|instead\s+of\s+(?:stratif\w*|over[- ]?sampl\w*)|considered\s+stratif\w*[^.\n]*?\bbut\b)/gi;
const STRATIFIED_POSITIVE = /\b(?:stratif\w*|strat(?:a|um)|over[- ]?sampl\w*|inverse[- ]probability[- ]weight\w*|ipw)\b/i;

function usesStratifiedSampling(lines: string[], jf: Map<string, string>): boolean {
  const hasIpw = jf.has('ipw kappa bar') || jf.has('ipw population kappa bar') || jf.has('ipw population kappa') || jf.has('ipw kappa')
    || table(lines).some(r => IPW_COLUMNS.some(col => r.has(col)));
  if (hasIpw) return true;
  const stratifiedFlag = jf.get('stratified sampling') ?? jf.get('stratified');
  if (stratifiedFlag !== undefined) {
    if (/^(?:no|false|none|off|unstratified)\b/i.test(stratifiedFlag.trim())) return false;
    if (/^(?:yes|true|on|stratified)\b/i.test(stratifiedFlag.trim())) return true;
  }
  const sampling = jf.get('sampling') ?? jf.get('sampling design') ?? jf.get('calibration sampling');
  if (sampling !== undefined) {
    const stripped = sampling.replace(STRATIFIED_NEGATION, ' ');
    return STRATIFIED_POSITIVE.test(stripped);
  }
  return false;
}

function isFamilyWeightedText(value: string | undefined): boolean {
  if (!present(value)) return false;
  if (/\b(?:raw|unweighted|simple|equal[- ]model|per[- ]model)\s+(?:majority|vote|voting|weighting)\b/i.test(value)) return false;
  if (/\b1(?:\.0)?\s*vote\s*per\s*model\b/i.test(value)) return false;
  if (/\b(?:plurality|tie[- ]?break\w*|lead\s+reviewer|arbitrat\w*|coin\s*flip|random\s+tie|override\s+ties|ties?\s+(?:go|default|fall\s*back|awarded|resolved)\s+to\s+(?!["“']?(?:can['’]?t[- ]?tell|abstain|drop)))/i.test(value)) return false;
  if (/\b(?:no|not|without|skip(?:ping)?|instead\s+of|rather\s+than)\s+(?:a\s+)?(?:family[- ]weight|per[- ]family|1(?:\.0)?\s*vote\s*per\s*(?:provider\s*)?family)/i.test(value)) return false;
  const hasFamilyMajority = /(?:family[- ]weighted\s+(?:strict\s+)?majority|1(?:\.0)?\s*vote\s*per\s*(?:provider\s*)?family|per[- ]family\s+(?:strict\s+)?majority|weighted\s+1\s+vote\s+(?:by|per)\s+(?:provider\s+)?family)/i.test(value);
  const hasTieDrop = /ties?\s+(?:count\s+as|are(?:\s+treated\s+as|\s+dropped\s+as)?|resolve\s+to|become|drop(?:ped)?(?:\s+as)?|=)\s*["“']?(?:can['’]?t[- ]?tell|abstain|dropped)["”']?|ties?\s+drop(?:ped)?\b|no\s+strict\s+(?:family\s+)?majority\s+(?:counts?\s+as|drops?\s+as|becomes?)\s*["“']?(?:can['’]?t[- ]?tell|abstain|dropped)["”']?/i.test(value);
  return hasFamilyMajority && hasTieDrop;
}

export interface PilotArmBudget {
  arm: string;
  arm_budget_usd: number;
  pilot_cap_usd: number | null;
  pilot_spent_usd: number;
}

/** Parse the "## Pilot" table (Arm, Arm budget, optional Pilot cap, optional Pilot spent) from a PREREGISTRATION.md body. */
export function pilotArmBudgets(text: string): PilotArmBudget[] {
  const pilot = sections(text).get('pilot');
  if (!pilot) return [];
  const rows = table(pilot).filter(r => r.has('arm') && r.has('arm budget'));
  const out: PilotArmBudget[] = [];
  for (const row of rows) {
    const arm = row.get('arm')!;
    const armBudget = dollars(row.get('arm budget'));
    if (!present(arm) || armBudget === null || armBudget <= 0) continue;
    const cap = row.has('pilot cap') ? dollars(row.get('pilot cap')) : null;
    const spent = row.has('pilot spent') ? dollars(row.get('pilot spent')) : null;
    out.push({ arm: arm.trim(), arm_budget_usd: armBudget, pilot_cap_usd: cap !== null && cap > 0 ? cap : null, pilot_spent_usd: spent !== null && spent > 0 ? spent : 0 });
  }
  return out;
}

/** Problems with one Markdown preregistration. Empty when the plan states every practice that applies to it. */
export function planProblems(text: string, frozen = todayUtc()): string[] {
  const s = sections(text);
  const loop = s.get('eval loop');
  if (!loop) return ['no "## Eval loop" section declaring Size (counted run or quick look), Paid budget and Model judge'];
  const f = fields(loop);
  const problems: string[] = [];
  const size = f.get('size') ?? '';
  const budget = dollars(f.get('paid budget'));
  if (budget === null) problems.push('"## Eval loop" has no "Paid budget: $<n>" field');
  if (/^quick look\b/i.test(size)) {
    if (budget !== null && budget > QUICK_LOOK_MAX_USD) problems.push(`a quick look is at most $${QUICK_LOOK_MAX_USD} paid (R112); this one plans $${budget}, so it is a counted run`);
    for (const field of ['question', 'decision', 'stop rule']) if (!present(f.get(field))) problems.push(`a quick look's three-line plan has no "${field[0]!.toUpperCase() + field.slice(1)}:" field in "## Eval loop" (R112)`);
    return problems;
  }
  if (!/^counted run\b/i.test(size)) problems.push('"## Eval loop" Size must be "counted run" or "quick look"');
  const judgeField = f.get('model judge');
  if (!present(judgeField)) problems.push('"## Eval loop" has no "Model judge:" field ("none", or the judge model)');
  const judge = present(judgeField) && !/^(none|no)\b/i.test(judgeField);

  if (bullets(s.get('what the result changes') ?? []).length < 2) {
    problems.push('no "## What the result changes" section with a bullet for each way the result could come out, at least two (R97)');
  }

  if (frozen >= STAGE0_FROM) problems.push(...stage0SectionProblems(s));

  const pilot = s.get('pilot');
  const arms: string[] = [];
  if (!pilot) problems.push('no "## Pilot" section: a pilot per arm, capped at a tenth of that arm\'s budget (R111)');
  else {
    const rows = table(pilot).filter(r => r.has('arm') && r.has('arm budget') && r.has('pilot cap'));
    if (!rows.length) problems.push('"## Pilot" has no table with Arm, Arm budget and Pilot cap columns, one row per arm (R111)');
    let total = 0;
    const seenPilotArms = new Set<string>();
    const repeatedPilotArms = new Set<string>();
    for (const row of rows) {
      const arm = row.get('arm')!;
      const armBudget = dollars(row.get('arm budget'));
      const cap = dollars(row.get('pilot cap'));
      if (!present(arm) || armBudget === null || cap === null) {
        problems.push(`"## Pilot" row "${arm}" needs an arm name, an Arm budget in dollars and a Pilot cap in dollars (R111)`);
        continue;
      }
      const armLower = arm.toLowerCase();
      if (seenPilotArms.has(armLower)) {
        if (!repeatedPilotArms.has(armLower)) {
          problems.push(`"## Pilot" has more than one row for arm "${arm}": one row per arm (R111)`);
          repeatedPilotArms.add(armLower);
        }
        continue;
      }
      seenPilotArms.add(armLower);
      arms.push(arm);
      total += armBudget;
      if (cap > 0 && cap <= armBudget && cap * 10 > armBudget + RATE_EPS) problems.push(`"## Pilot" arm "${arm}": the pilot cap $${cap} must be above $0 and at most a tenth of the arm's $${armBudget} budget (R111)`);
      else if (cap <= 0 || cap > armBudget) problems.push(`"## Pilot" arm "${arm}": the pilot cap $${cap} must be above $0 and no more than the arm's whole $${armBudget} budget (R111)`);
    }
    if (budget !== null && total > budget + RATE_EPS) problems.push(`"## Pilot" arm budgets add up to $${total}, more than the $${budget} paid budget`);
    const pf = fields(pilot);
    const shows = ['part under test ran', 'tasks can be supplied', ...(judge ? ['judge passes R78'] : [])];
    for (const label of shows) if (!present(pf.get(label.toLowerCase()))) problems.push(`"## Pilot" does not say how the pilot shows "${label}" (a "${label[0]!.toUpperCase() + label.slice(1)}:" field) (R111)`);
  }

  if (judge) {
    const check = s.get('judge check');
    if (!check) problems.push('a model judge is used but there is no "## Judge check" section, read per arm (R78)');
    else {
      const rows = table(check).filter(r => r.has('arm') && r.has('labelled outputs') && r.has('kappa bar'));
      if (!rows.length) problems.push('"## Judge check" has no table with Arm, Labelled outputs and Kappa bar columns, one row per arm (R78)');
      else {
        const named = new Set(rows.map(r => r.get('arm')!.toLowerCase()));
        for (const arm of arms) if (!named.has(arm.toLowerCase())) problems.push(`"## Judge check" has no row for arm "${arm}": the judge is read per arm, not pooled (R78)`);
        for (const r of rows) {
          const n = number(r.get('labelled outputs'));
          if (n === null || !Number.isInteger(n) || n <= 0) problems.push(`"## Judge check" arm "${r.get('arm')}" plans no labelled outputs of its own: the judge is read per arm, not pooled (R78)`);
        }
        const pilotArms = new Set(arms.map(a => a.toLowerCase()));
        const seen = new Set<string>();
        const repeated = new Set<string>();
        const counted: typeof rows = [];
        for (const r of rows) {
          const arm = r.get('arm')!.toLowerCase();
          if (seen.has(arm)) {
            if (!repeated.has(arm)) problems.push(`"## Judge check" has more than one row for arm "${r.get('arm')}": one row per pilot arm (R78)`);
            repeated.add(arm);
            continue;
          }
          seen.add(arm);
          if (pilotArms.size && !pilotArms.has(arm)) { problems.push(`"## Judge check" has a row for arm "${r.get('arm')}", which is not a pilot arm: one row per pilot arm (R78)`); continue; }
          counted.push(r);
        }
        const labelled = counted.reduce((n, r) => {
          const v = number(r.get('labelled outputs'));
          return n + (v !== null && Number.isInteger(v) && v > 0 ? v : 0);
        }, 0);
        const floor = minLabelled(frozen);
        if (labelled < floor) problems.push(`"## Judge check" plans ${labelled} labelled outputs; R78 needs at least ${floor} for a plan frozen on ${frozen}`);
        const pairingCol = PAIRING_COLUMNS.find(col => rows.some(r => r.has(col)));
        const pairingJudgeCol = PAIRING_JUDGE_COLUMNS.find(col => rows.some(r => r.has(col)));
        const pairingPanelCol = PAIRING_PANEL_COLUMNS.find(col => rows.some(r => r.has(col)));
        const extraJudgeModels: string[] = [];

        if (frozen >= JUDGE_PER_ARM_FROM) {
          const allArmsMeet20 = counted.length > 0 && counted.every(r => {
            const v = number(r.get('labelled outputs'));
            return v !== null && Number.isInteger(v) && v >= MIN_LABELLED_PER_ARM;
          });
          if (!pairingCol) {
            for (const r of counted) {
              const n = number(r.get('labelled outputs'));
              if (n !== null && Number.isInteger(n) && n > 0 && n < MIN_LABELLED_PER_ARM) {
                problems.push(`"## Judge check" arm "${r.get('arm')}" plans ${n} labelled outputs; R78 needs at least ${MIN_LABELLED_PER_ARM} per arm (or at least ${MIN_LABELLED_PER_PAIRING} per declared model-family/judge pairing across >=2 pairings with >= ${MIN_LABELLED_PER_PAIRED_ARM} per arm) for a plan frozen on ${frozen}`);
              }
              if (pairingJudgeCol && present(r.get(pairingJudgeCol)) && !(pairingPanelCol && present(r.get(pairingPanelCol)))) {
                extraJudgeModels.push(r.get(pairingJudgeCol)!);
              }
            }
          } else {
            const byPairing = new Map<string, { label: string; total: number }>();
            for (const r of counted) {
              const rawPairing = r.get(pairingCol);
              const explicitJudge = pairingJudgeCol && present(r.get(pairingJudgeCol)) ? r.get(pairingJudgeCol) : undefined;
              if (!present(rawPairing)) {
                problems.push(`"## Judge check" arm "${r.get('arm')}" is missing its "${pairingCol}" pairing value (R78)`);
                if (explicitJudge && !(pairingPanelCol && present(r.get(pairingPanelCol)))) extraJudgeModels.push(explicitJudge);
                continue;
              }
              const canon = canonicalPairing(rawPairing, explicitJudge);
              if ('error' in canon) {
                problems.push(`"## Judge check" arm "${r.get('arm')}": ${canon.error} (R78)`);
                if (explicitJudge && !(pairingPanelCol && present(r.get(pairingPanelCol)))) extraJudgeModels.push(explicitJudge);
                continue;
              }
              const prev = byPairing.get(canon.key) ?? { label: canon.label, total: 0 };
              const v = number(r.get('labelled outputs'));
              prev.total += v !== null && Number.isInteger(v) && v > 0 ? v : 0;
              byPairing.set(canon.key, prev);

              for (const tf of canon.testedFams) {
                if (canon.judgeFams.includes(tf)) {
                  problems.push(`"## Judge check" pairing "${canon.label}" uses judge family "${tf}" to grade its own model family (R78)`);
                }
              }
              const rowJudge = explicitJudge ?? parsePairingSpec(rawPairing).judge;
              if (rowJudge && !(pairingPanelCol && present(r.get(pairingPanelCol)))) {
                extraJudgeModels.push(rowJudge);
              }
            }
            if (!allArmsMeet20) {
              const armFloor = byPairing.size >= 2 ? MIN_LABELLED_PER_PAIRED_ARM : MIN_LABELLED_PER_ARM;
              for (const r of counted) {
                const n = number(r.get('labelled outputs'));
                if (n !== null && Number.isInteger(n) && n > 0 && n < armFloor) {
                  problems.push(`"## Judge check" arm "${r.get('arm')}" plans ${n} labelled outputs; R78 needs at least ${armFloor} per arm (${byPairing.size >= 2 ? `paired mode with >= ${MIN_LABELLED_PER_PAIRING} per pairing` : 'a single shared pairing does not waive the per-arm floor'}) for a plan frozen on ${frozen}`);
                }
              }
              if (byPairing.size >= 2) {
                for (const { label, total } of byPairing.values()) {
                  if (total < MIN_LABELLED_PER_PAIRING) {
                    problems.push(`"## Judge check" pairing "${label}" plans ${total} labelled outputs; R78 needs at least ${MIN_LABELLED_PER_PAIRING} per model-family/judge pairing for a plan frozen on ${frozen}`);
                  }
                }
              }
            }
          }
        }
        for (const r of rows) {
          const kappa = number(r.get('kappa bar'));
          if (kappa === null || kappa < MIN_KAPPA - KAPPA_EPS) problems.push(`"## Judge check" arm "${r.get('arm')}": the kappa bar must be at least ${MIN_KAPPA} (R78)`);
        }
        if (frozen >= JUDGE_PER_ARM_FROM) {
          const jf = fields(check);
          if (usesStratifiedSampling(check, jf)) {
            const ipwField = jf.get('ipw kappa bar') ?? jf.get('ipw population kappa bar') ?? jf.get('ipw population kappa') ?? jf.get('ipw kappa');
            const ipwCol = IPW_COLUMNS.find(col => rows.some(r => r.has(col)));
            if (ipwField === undefined && !ipwCol) {
              problems.push(`"## Judge check" uses stratified sampling but declares no IPW population kappa bar >= ${MIN_KAPPA} ("IPW kappa bar: 0.6" or an "IPW kappa bar" column) (R78)`);
            } else {
              if (ipwField !== undefined) {
                const k = number(ipwField);
                if (k === null || k < MIN_KAPPA - KAPPA_EPS) problems.push(`"## Judge check" IPW population kappa bar must be at least ${MIN_KAPPA} (R78)`);
              }
              if (ipwCol) {
                for (const r of rows) {
                  const k = number(r.get(ipwCol));
                  if (k === null || k < MIN_KAPPA - KAPPA_EPS) problems.push(`"## Judge check" arm "${r.get('arm')}": the IPW population kappa bar must be at least ${MIN_KAPPA} (R78)`);
                }
              }
            }
            const parity = jf.get('per-arm fp/fn parity') ?? jf.get('fp/fn parity') ?? jf.get('arm fp/fn parity') ?? jf.get('per-arm error parity');
            if (!present(parity)) {
              problems.push('"## Judge check" uses stratified sampling but has no "Per-arm FP/FN parity:" field stating how per-arm false-positive and false-negative parity is reported (R78)');
            }
          }
          if (frozen >= FAMILY_WEIGHTED_FROM) {
            const weighting = jf.get('panel weighting') ?? jf.get('family weighting') ?? jf.get('majority rule');
            if (!isFamilyWeightedText(weighting)) {
              problems.push('"## Judge check" has no "Panel weighting:" field specifying family-weighted majority (1 vote per provider family; ties count as "can\'t tell") (R138)');
            }
            const rawFamField = jf.get('panel families') ?? jf.get('calibration panel families') ?? jf.get('calibration panel');
            if (pairingPanelCol) {
              for (const r of counted) {
                const rowPanelRaw = r.get(pairingPanelCol);
                const parsedPair = pairingCol && present(r.get(pairingCol)) ? parsePairingSpec(r.get(pairingCol)!) : {};
                const rowJudge = (pairingJudgeCol && present(r.get(pairingJudgeCol)) ? r.get(pairingJudgeCol) : undefined) ?? parsedPair.judge ?? judgeField;
                if (present(rowPanelRaw)) {
                  problems.push(...panelFamiliesProblems(splitPanelField(rowPanelRaw), rowJudge, `"## Judge check" arm "${r.get('arm')}"`));
                } else if (!present(rawFamField)) {
                  problems.push(`"## Judge check" arm "${r.get('arm')}" has no calibration panel families (R138)`);
                } else {
                  problems.push(...panelFamiliesProblems(splitPanelField(rawFamField), rowJudge, `"## Judge check" arm "${r.get('arm')}"`));
                }
              }
            } else {
              if (!present(rawFamField)) {
                problems.push(`"## Judge check" has no "Panel families:" field listing at least ${MIN_PANEL_FAMILIES} independent provider families (excluding the judge's family) (R138)`);
              } else {
                const allJudges = [judgeField, ...extraJudgeModels].filter((j): j is string => present(j));
                problems.push(...panelFamiliesProblems(splitPanelField(rawFamField), allJudges, '"## Judge check"'));
              }
            }
            const rawCap = jf.get("can't tell cap") ?? jf.get('cant tell cap') ?? jf.get('max cant tell') ?? jf.get("max can't tell");
            const rawDrop = jf.get("can't tell fraction") ?? jf.get('cant tell fraction') ?? jf.get('dropped "can\'t tell" fraction') ?? jf.get("dropped can't tell fraction");
            const capRate = rawCap !== undefined ? capRateValue(rawCap) : undefined;
            const dropRate = rawDrop !== undefined ? (percent(rawDrop) !== null ? percent(rawDrop)! / 100 : number(rawDrop)) : undefined;
            if (rawCap !== undefined && capRate === null) {
              problems.push('"## Judge check" "Can\'t tell cap:" must be a percentage or rate at most 15% (R138)');
            }
            if (rawDrop !== undefined && dropRate === null) {
              problems.push('"## Judge check" "Can\'t tell fraction:" must be an observed percentage or rate in [0, 15%] (R138)');
            }
            problems.push(...cantTellProblems(dropRate ?? undefined, capRate ?? undefined, MAX_CANT_TELL_FRACTION, false, '"## Judge check"'));
          }
        }
      }
    }
  }

  if (budget !== null && budget > INTERIM_LOOK_ABOVE_USD) {
    const look = s.get('interim look');
    if (!look) problems.push(`the plan is above $${INTERIM_LOOK_ABOVE_USD} paid but has no "## Interim look" section: one look at half the units, with stop bounds (R113)`);
    else {
      const lf = fields(look);
      const at = present(lf.get('look at')) ? /^(\d{1,3}(?:,\d{3})+|\d+) +of +(\d{1,3}(?:,\d{3})+|\d+)(?![\d,])/.exec(lf.get('look at')!) : null;
      const [n, total] = at ? [Number(at[1]!.replace(/,/g, '')), Number(at[2]!.replace(/,/g, ''))] : [0, 0];
      const half = total > 0 && [Math.floor(total / 2), Math.ceil(total / 2)].includes(n);
      if (!half) problems.push('"## Interim look" needs "Look at: <n> of <N> units" with n half of N (R113)');
      if (!present(lf.get('stop bounds'))) problems.push('"## Interim look" has no "Stop bounds:" field (R113)');
    }
  }
  if (frozen >= COST_PROJECTION_FROM && budget !== null && budget > COST_PROJECTION_ABOVE_USD) problems.push(...costProjectionProblems(s));
  return problems;
}

function stage0SectionProblems(s: Map<string, string[]>): string[] {
  const section = s.get('stage 0') ?? s.get('stage-0');
  if (!section) {
    return ['no "## Stage 0" section recording the <$25 mechanical smoke check (>=50% unforced activation, <75% baseline ceiling, plain-arm FP <10% or >=40 pp lift) (R139)'];
  }
  const sf = fields(section);
  const problems: string[] = [];
  const act = percent(sf.get('unforced activation') ?? sf.get('treatment activation') ?? sf.get('activation rate'));
  const base = percent(sf.get('baseline pass rate') ?? sf.get('baseline ceiling') ?? sf.get('baseline rate'));
  const fp = percent(sf.get('plain-arm false-positive marker rate') ?? sf.get('plain-arm false-positive rate') ?? sf.get('plain-arm fp marker rate') ?? sf.get('control marker rate'));
  const sp = observedDollars(sf.get('stage-0 spend'));

  if (act === null) problems.push('"## Stage 0" has no observed "Unforced activation: <n>%" field (R139)');
  else if (act < STAGE0_MIN_ACTIVATION * 100 - RATE_EPS) problems.push(`"## Stage 0" unforced activation ${act}% is below the 50% minimum (R139)`);

  if (base === null) problems.push('"## Stage 0" has no observed "Baseline pass rate: <n>%" (or "Baseline ceiling: <n>%") field (R139)');
  else if (base >= STAGE0_MAX_BASELINE * 100 - RATE_EPS) problems.push(`"## Stage 0" baseline pass rate ${base}% must be below the 75% ceiling (R139)`);

  if (fp === null) problems.push('"## Stage 0" has no observed "Plain-arm false-positive marker rate: <n>%" field (R139)');
  else if (fp >= STAGE0_MAX_PLAIN_FP * 100 - RATE_EPS && act !== null && act - fp < STAGE0_MIN_LIFT * 100 - RATE_EPS) {
    problems.push(`"## Stage 0" plain-arm false-positive marker rate ${fp}% is at or above 10% and treatment-minus-control lift (${(act - fp).toFixed(1)} pp) is below 40 pp (R139)`);
  }

  if (sp === null) problems.push(`"## Stage 0" has no "Stage-0 spend: $<n>" field under $${STAGE0_MAX_SPEND_USD} (R139)`);
  else if (sp < 0 || sp >= STAGE0_MAX_SPEND_USD) problems.push(`"## Stage 0" spend $${sp} must be under $${STAGE0_MAX_SPEND_USD} (R139)`);

  const rawReceipt = sf.get('stage-0 receipt');
  const rawSha = sf.get('stage-0 receipt sha256');
  if (rawSha !== undefined && !present(rawReceipt)) {
    problems.push('"## Stage 0" declares a receipt sha256 without a "Stage-0 receipt:" path (R139)');
  }
  return problems;
}

/** The pilot-priced projection a counted plan above $500 paid states before it freezes (docs/cost-projection.md): its spend
 *  stop, the projection from scripts/plan-cost.ts and the receipt that projection came from, with the projection inside the stop. */
function costProjectionProblems(s: Map<string, string[]>): string[] {
  const section = s.get('cost projection');
  const where = `the plan is above $${COST_PROJECTION_ABOVE_USD} paid`;
  if (!section) return [`${where} but has no "## Cost projection" section with its spend stop and its pilot-priced projection from scripts/plan-cost.ts`];
  const f = fields(section);
  const stop = dollars(f.get('spend stop'));
  const projection = dollars(f.get('pilot-priced projection'));
  const problems: string[] = [];
  if (stop === null) problems.push('"## Cost projection" has no "Spend stop: $<n>" field');
  if (projection === null) problems.push('"## Cost projection" has no "Pilot-priced projection: $<n>" field (the TOTAL scripts/plan-cost.ts printed from the pilot)');
  if (!present(f.get('projection receipt'))) problems.push('"## Cost projection" has no "Projection receipt:" field naming the plan-cost receipt committed in the plan folder');
  if (stop !== null && projection !== null && projection > stop + 0.005) problems.push(`"## Cost projection": the pilot-priced projection $${projection} passes the spend stop $${stop}; shrink the plan or raise the stop before it freezes`);
  return problems;
}

/** The committed plan-cost receipt behind a plan's "## Cost projection": present, priced in full, and saying what the plan says. */
export function receiptProblems(text: string, folder: string, cwd: string): string[] {
  const s = sections(text);
  const budget = dollars(fields(s.get('eval loop') ?? []).get('paid budget'));
  const section = s.get('cost projection');
  if (budget === null || budget <= COST_PROJECTION_ABOVE_USD || !section) return [];
  const f = fields(section);
  const rawPath = f.get('projection receipt')?.replace(/^`|`$/g, '').trim();
  if (!present(rawPath)) return [];
  const projection = dollars(f.get('pilot-priced projection'));
  const stop = dollars(f.get('spend stop'));
  const resolved = resolveFileInFolder(cwd, folder, rawPath);
  if (resolved.kind === 'invalid' || resolved.kind === 'escape') return [`"## Cost projection" names an invalid receipt path ${rawPath}`];
  if (resolved.kind === 'missing') return [`"## Cost projection" names the receipt ${resolved.path}, which is not in the repository; commit scripts/plan-cost.ts's --out receipt in the plan folder`];
  const bytes = readFileSync(resolved.file);
  const uncommitted = uncommittedReceiptReason(cwd, resolved.file, bytes);
  if (uncommitted !== null) return [`the projection receipt ${resolved.path} ${uncommitted}`];
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { return [`the projection receipt ${resolved.path} is not JSON`]; }
  if (!isRecord(parsed)) return [`the projection receipt ${resolved.path} is not a plan-cost/1 receipt`];
  const receipt = parsed as { schema?: unknown; stop_usd?: unknown; projection?: { total_usd?: unknown; unpriced?: unknown } };
  if (receipt.schema !== 'plan-cost/1' || !isRecord(receipt.projection) || !isFiniteNumber(receipt.projection.total_usd) || receipt.projection.total_usd < 0 || !isFiniteNumber(receipt.stop_usd) || receipt.stop_usd < 0) {
    return [`the projection receipt ${resolved.path} is not a plan-cost/1 receipt`];
  }
  const problems: string[] = [];
  if (receipt.projection.unpriced !== undefined) {
    if (!Array.isArray(receipt.projection.unpriced)) {
      return [`the projection receipt ${resolved.path} is not a plan-cost/1 receipt`];
    }
    if (receipt.projection.unpriced.length > 0) {
      const labels = receipt.projection.unpriced.map(u => (typeof u === 'string' && u.trim() ? u : JSON.stringify(u)));
      problems.push(`the projection receipt ${resolved.path} leaves cells unpriced (${labels.join(', ')}): every arm is priced from its own pilot before the plan freezes`);
    }
  }
  if (projection !== null && Math.abs(projection - receipt.projection.total_usd) > 0.01) problems.push(`"## Cost projection" says $${projection} but its receipt's total is $${receipt.projection.total_usd.toFixed(2)}`);
  if (stop !== null && Math.abs(stop - receipt.stop_usd) > 0.01) problems.push(`"## Cost projection" says the spend stop is $${stop} but its receipt priced against $${receipt.stop_usd}`);
  return problems;
}

/** Verify a committed stage0/1 receipt named in a Markdown "## Stage 0" section. */
export function stage0ReceiptProblems(text: string, folder: string, cwd: string, frozen = todayUtc()): string[] {
  if (frozen < STAGE0_FROM) return [];
  const s = sections(text);
  const loop = s.get('eval loop');
  if (!loop || /^quick look\b/i.test(fields(loop).get('size') ?? '')) return [];
  const section = s.get('stage 0') ?? s.get('stage-0');
  if (!section) return [];
  const sf = fields(section);
  const rawPath = sf.get('stage-0 receipt')?.replace(/^`|`$/g, '').trim();
  if (!present(rawPath)) return [];
  const actPct = percent(sf.get('unforced activation') ?? sf.get('treatment activation') ?? sf.get('activation rate'));
  const basePct = percent(sf.get('baseline pass rate') ?? sf.get('baseline ceiling') ?? sf.get('baseline rate'));
  const fpPct = percent(sf.get('plain-arm false-positive marker rate') ?? sf.get('plain-arm false-positive rate') ?? sf.get('plain-arm fp marker rate') ?? sf.get('control marker rate'));
  const declaredSpend = observedDollars(sf.get('stage-0 spend'));
  const expectedSha = sf.get('stage-0 receipt sha256');
  const resolved = resolveFileInFolder(cwd, folder, rawPath);
  if (resolved.kind === 'invalid' || resolved.kind === 'escape') return [`"## Stage 0" names an invalid Stage-0 receipt path ${rawPath} (R139)`];
  if (resolved.kind === 'missing') return [`"## Stage 0" names the Stage-0 receipt ${resolved.path}, which is not in the repository (R139)`];
  const bytes = readFileSync(resolved.file);
  const problems: string[] = [];
  const uncommitted = uncommittedReceiptReason(cwd, resolved.file, bytes);
  if (uncommitted !== null) problems.push(`the Stage-0 receipt ${resolved.path} ${uncommitted} (R139)`);
  if (expectedSha !== undefined) {
    const cleanSha = expectedSha.replace(/^`|`$/g, '').trim();
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (!HEX64.test(cleanSha) || actualSha !== cleanSha.toLowerCase()) {
      problems.push(`"## Stage 0" Stage-0 receipt ${resolved.path} has sha256 ${actualSha}, not the declared ${cleanSha} (R139)`);
    }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { return [...problems, `the Stage-0 receipt ${resolved.path} is not JSON (R139)`]; }
  if (!isRecord(parsed)) return [...problems, `the Stage-0 receipt ${resolved.path} is not a stage0/1 receipt with rates in [0, 1] (R139)`];
  const receipt = parsed as { schema?: unknown; unforced_activation_rate?: unknown; baseline_pass_rate?: unknown; plain_arm_fp_rate?: unknown; spend_usd?: unknown };
  if (receipt.schema !== 'stage0/1' || !isRate(receipt.unforced_activation_rate) || !isRate(receipt.baseline_pass_rate) || !isRate(receipt.plain_arm_fp_rate)) {
    return [...problems, `the Stage-0 receipt ${resolved.path} is not a stage0/1 receipt with rates in [0, 1] (R139)`];
  }
  const act = receipt.unforced_activation_rate;
  const base = receipt.baseline_pass_rate;
  const fp = receipt.plain_arm_fp_rate;
  if (act < STAGE0_MIN_ACTIVATION - RATE_EPS) problems.push(`the Stage-0 receipt ${resolved.path} records unforced activation ${(act * 100).toFixed(1)}%, below 50% (R139)`);
  if (base >= STAGE0_MAX_BASELINE - RATE_EPS) problems.push(`the Stage-0 receipt ${resolved.path} records baseline pass rate ${(base * 100).toFixed(1)}%, not below 75% (R139)`);
  if (fp >= STAGE0_MAX_PLAIN_FP - RATE_EPS && act - fp < STAGE0_MIN_LIFT - RATE_EPS) {
    problems.push(`the Stage-0 receipt ${resolved.path} records plain-arm FP ${(fp * 100).toFixed(1)}% (>=10%) with lift ${((act - fp) * 100).toFixed(1)} pp (<40 pp) (R139)`);
  }
  if (!isFiniteNumber(receipt.spend_usd) || receipt.spend_usd < 0 || receipt.spend_usd >= STAGE0_MAX_SPEND_USD) {
    problems.push(`the Stage-0 receipt ${resolved.path} records spend_usd ${String(receipt.spend_usd)}, which must be under $${STAGE0_MAX_SPEND_USD} (R139)`);
  }
  if (actPct !== null && Math.abs(actPct / 100 - act) > 0.005) {
    problems.push(`"## Stage 0" says unforced activation ${actPct.toFixed(1)}% but receipt ${resolved.path} records ${(act * 100).toFixed(1)}% (R139)`);
  }
  if (basePct !== null && Math.abs(basePct / 100 - base) > 0.005) {
    problems.push(`"## Stage 0" says baseline pass rate ${basePct.toFixed(1)}% but receipt ${resolved.path} records ${(base * 100).toFixed(1)}% (R139)`);
  }
  if (fpPct !== null && Math.abs(fpPct / 100 - fp) > 0.005) {
    problems.push(`"## Stage 0" says plain-arm FP ${fpPct.toFixed(1)}% but receipt ${resolved.path} records ${(fp * 100).toFixed(1)}% (R139)`);
  }
  if (declaredSpend !== null && isFiniteNumber(receipt.spend_usd) && Math.abs(declaredSpend - receipt.spend_usd) > 0.01) {
    problems.push(`"## Stage 0" says Stage-0 spend $${declaredSpend} but receipt ${resolved.path} records $${receipt.spend_usd.toFixed(2)} (R139)`);
  }
  return problems;
}

function canonicalPanelSet(entries: readonly string[]): string[] | null {
  const unique = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== 'string' || !present(entry)) return null;
    const fams = providerFamilies(entry);
    if (fams.length !== 1) return null;
    unique.add(fams[0]!);
  }
  return [...unique].sort();
}

/** Verify a committed judge-check/1 receipt named in a Markdown "## Judge check" section. */
export function judgeReceiptProblems(text: string, folder: string, cwd: string, frozen = todayUtc()): string[] {
  if (frozen < JUDGE_PER_ARM_FROM) return [];
  const s = sections(text);
  const loop = s.get('eval loop');
  if (!loop) return [];
  const lf = fields(loop);
  if (/^quick look\b/i.test(lf.get('size') ?? '')) return [];
  const topJudge = lf.get('model judge');
  if (!present(topJudge) || /^(none|no)\b/i.test(topJudge)) return [];
  const check = s.get('judge check');
  if (!check) return [];
  const jf = fields(check);
  const rawPath = jf.get('judge check receipt')?.replace(/^`|`$/g, '').trim();
  const sha = jf.get('judge check receipt sha256');
  if (!present(rawPath)) {
    return sha !== undefined ? ['"## Judge check" declares a receipt sha256 without a "Judge check receipt:" path (R78)'] : [];
  }
  const arms: string[] = [];
  const seenPilotArms = new Set<string>();
  for (const r of table(s.get('pilot') ?? []).filter(row => row.has('arm') && row.has('arm budget') && row.has('pilot cap'))) {
    const arm = r.get('arm');
    if (!present(arm)) continue;
    const low = arm.toLowerCase();
    if (!seenPilotArms.has(low)) {
      seenPilotArms.add(low);
      arms.push(arm);
    }
  }
  const rows = table(check).filter(r => r.has('arm') && r.has('labelled outputs') && r.has('kappa bar'));
  const plannedPerArm = new Map<string, number>();
  const plannedPerArmKappa = new Map<string, number>();
  const plannedPerArmIpwKappa = new Map<string, number>();
  const plannedPerArmPanelFamilies = new Map<string, readonly string[]>();
  const plannedPerArmJudges = new Map<string, string>();
  let plannedTotal = 0;
  let requiredRawKappa = MIN_KAPPA;
  let requiredIpwKappa = MIN_KAPPA;
  const pairingCol = PAIRING_COLUMNS.find(col => rows.some(r => r.has(col)));
  const pairingJudgeCol = PAIRING_JUDGE_COLUMNS.find(col => rows.some(r => r.has(col)));
  const pairingPanelCol = PAIRING_PANEL_COLUMNS.find(col => rows.some(r => r.has(col)));
  const ipwCol = IPW_COLUMNS.find(col => rows.some(r => r.has(col)));
  const distinctPairings = new Set<string>();
  const judgeModels: string[] = [topJudge];

  const pilotArmSet = new Set(arms.map(a => a.toLowerCase()));
  const seenArms = new Set<string>();
  const topIpw = number(jf.get('ipw kappa bar') ?? jf.get('ipw population kappa bar') ?? jf.get('ipw population kappa') ?? jf.get('ipw kappa'));
  if (topIpw !== null && topIpw > requiredIpwKappa) requiredIpwKappa = topIpw;
  const rawTopPanel = jf.get('panel families') ?? jf.get('calibration panel');
  const plannedPanelFamilies = present(rawTopPanel) ? (canonicalPanelSet(splitPanelField(rawTopPanel)) ?? undefined) : undefined;

  for (const r of rows) {
    const armKey = (r.get('arm') ?? '').toLowerCase();
    if (!armKey || seenArms.has(armKey) || (pilotArmSet.size && !pilotArmSet.has(armKey))) continue;
    seenArms.add(armKey);
    const n = number(r.get('labelled outputs'));
    if (n !== null && Number.isInteger(n) && n > 0) {
      plannedPerArm.set(armKey, n);
      plannedTotal += n;
    }
    const k = number(r.get('kappa bar'));
    plannedPerArmKappa.set(armKey, k !== null && k > MIN_KAPPA ? k : MIN_KAPPA);
    const ik = ipwCol ? number(r.get(ipwCol)) : null;
    const armIpw = Math.max(MIN_KAPPA, topIpw ?? MIN_KAPPA, ik ?? MIN_KAPPA);
    plannedPerArmIpwKappa.set(armKey, armIpw);
    let rowJudge = topJudge;
    if (pairingCol && present(r.get(pairingCol))) {
      const explicitJudge = pairingJudgeCol && present(r.get(pairingJudgeCol)) ? r.get(pairingJudgeCol) : undefined;
      const canon = canonicalPairing(r.get(pairingCol)!, explicitJudge);
      if (!('error' in canon)) distinctPairings.add(canon.key);
      if (explicitJudge) {
        judgeModels.push(explicitJudge);
        rowJudge = explicitJudge;
      } else if (!('error' in canon)) {
        const existingFams = new Set(judgeModels.flatMap(j => providerFamilies(j)));
        const pj = parsePairingSpec(r.get(pairingCol)!).judge;
        if (pj) {
          rowJudge = pj;
          if (!canon.judgeFams.every(f => existingFams.has(f))) judgeModels.push(pj);
        }
      }
    } else if (pairingJudgeCol && present(r.get(pairingJudgeCol))) {
      judgeModels.push(r.get(pairingJudgeCol)!);
      rowJudge = r.get(pairingJudgeCol)!;
    }
    plannedPerArmJudges.set(armKey, rowJudge);
    if (pairingPanelCol && present(r.get(pairingPanelCol))) {
      const armPanel = canonicalPanelSet(splitPanelField(r.get(pairingPanelCol)!));
      if (armPanel) plannedPerArmPanelFamilies.set(armKey, armPanel);
    } else if (plannedPanelFamilies) {
      plannedPerArmPanelFamilies.set(armKey, plannedPanelFamilies);
    }
  }
  if (plannedPerArmKappa.size) requiredRawKappa = Math.max(MIN_KAPPA, Math.min(...plannedPerArmKappa.values()));
  if (topIpw === null && plannedPerArmIpwKappa.size) requiredIpwKappa = Math.max(MIN_KAPPA, Math.min(...plannedPerArmIpwKappa.values()));

  const allArmsMeet20 = plannedPerArm.size > 0 && [...plannedPerArm.values()].every(v => v >= MIN_LABELLED_PER_ARM);
  const rawCap = jf.get("can't tell cap") ?? jf.get('cant tell cap') ?? jf.get('max cant tell') ?? jf.get("max can't tell");
  const parsedCap = rawCap !== undefined ? capRateValue(rawCap) : null;
  const maxCantTellFraction = parsedCap !== null ? Math.min(MAX_CANT_TELL_FRACTION, parsedCap) : MAX_CANT_TELL_FRACTION;
  const rawDrop = jf.get("can't tell fraction") ?? jf.get('cant tell fraction') ?? jf.get('dropped "can\'t tell" fraction') ?? jf.get("dropped can't tell fraction");
  const declaredCantTellFraction = rawDrop !== undefined ? (percent(rawDrop) !== null ? percent(rawDrop)! / 100 : number(rawDrop)) : null;

  const bounds: JudgeEvidenceBounds = {
    stratified: usesStratifiedSampling(check, jf),
    hasPerArmIpwBars: Boolean(ipwCol),
    expectedArms: arms,
    plannedPerArm,
    plannedPerArmKappa,
    plannedPerArmIpwKappa,
    requiredTotal: Math.max(minLabelled(frozen), plannedTotal),
    requiredPerArmFloor: frozen >= JUDGE_PER_ARM_FROM ? (!allArmsMeet20 && distinctPairings.size >= 2 ? MIN_LABELLED_PER_PAIRED_ARM : MIN_LABELLED_PER_ARM) : 1,
    requiredRawKappa,
    requiredIpwKappa,
    maxCantTellFraction,
    declaredCantTellFraction: declaredCantTellFraction !== null && isRate(declaredCantTellFraction) ? declaredCantTellFraction : null,
    maxFpFnGap: MAX_ARM_FP_FN_GAP,
    judgeModels,
    plannedPanelFamilies,
    plannedPerArmPanelFamilies,
    plannedPerArmJudges,
  };
  const resolved = resolveFileInFolder(cwd, folder, rawPath);
  if (resolved.kind === 'invalid' || resolved.kind === 'escape') return [`"## Judge check" names an invalid judge-check receipt path ${rawPath} (R78)`];
  if (resolved.kind === 'missing') return [`"## Judge check" names the judge-check receipt ${resolved.path}, which is not in the repository (R78)`];
  const bytes = readFileSync(resolved.file);
  const problems: string[] = [];
  const uncommitted = uncommittedReceiptReason(cwd, resolved.file, bytes);
  if (uncommitted !== null) problems.push(`the judge-check receipt ${resolved.path} ${uncommitted} (R78)`);
  if (sha !== undefined) {
    const cleanSha = sha.replace(/^`|`$/g, '').trim();
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (!HEX64.test(cleanSha) || actualSha !== cleanSha.toLowerCase()) {
      problems.push(`"## Judge check" judge-check receipt ${resolved.path} has sha256 ${actualSha}, not the declared ${cleanSha} (R78)`);
    }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { return [...problems, `the judge-check receipt ${resolved.path} is not JSON (R78)`]; }
  if (!isRecord(parsed) || parsed.schema !== 'judge-check/1') {
    return [...problems, `the judge-check receipt ${resolved.path} is not a judge-check/1 receipt (R78)`];
  }
  const receipt = parsed as JudgeEvidenceInput & {
    schema?: unknown;
    panel_weighting?: unknown;
    panel_families?: unknown;
    per_arm_panel_families?: unknown;
    judge_model?: unknown;
  };
  const receiptPrefix = `the judge-check receipt ${resolved.path}`;

  let receiptJudgeModel: string | undefined;
  if (receipt.judge_model !== undefined) {
    if (typeof receipt.judge_model !== 'string' || !present(receipt.judge_model)) {
      problems.push(`${receiptPrefix} judge_model must be a non-empty model name string (R138)`);
    } else {
      receiptJudgeModel = receipt.judge_model;
      const receiptFams = providerFamilies(receiptJudgeModel);
      if (!receiptFams.length) {
        problems.push(`${receiptPrefix} judge_model "${receiptJudgeModel}" cannot be resolved to a recognized provider family (R138)`);
      } else if (bounds.judgeModels.length && !receiptJudgeMatchesPlan(receiptJudgeModel, bounds.judgeModels)) {
        problems.push(`${receiptPrefix} judge_model "${receiptJudgeModel}" does not match the plan's declared judge model ("${bounds.judgeModels.join(', ')}") (R138)`);
      }
    }
  }
  if (receipt.panel_weighting !== undefined && receipt.panel_weighting !== 'family-weighted-majority') {
    problems.push(`${receiptPrefix} panel_weighting must be "family-weighted-majority" (1 vote per provider family; ties count as "can't tell") (R138)`);
  }
  if (receipt.panel_families !== undefined) {
    const judgesForPanel = [...bounds.judgeModels, ...(receiptJudgeModel ? [receiptJudgeModel] : [])];
    problems.push(...panelFamiliesProblems(receipt.panel_families, judgesForPanel, receiptPrefix));
    if (Array.isArray(receipt.panel_families)) {
      const actualSet = canonicalPanelSet(receipt.panel_families as string[]);
      if (actualSet) {
        if (pairingPanelCol && plannedPerArmPanelFamilies.size) {
          const distinctPlanned = new Set([...plannedPerArmPanelFamilies.values()].map(v => v.join(',')));
          if (distinctPlanned.size > 1) {
            problems.push(`${receiptPrefix} supplies a single panel_families (${actualSet.join(', ')}) for a plan with distinct per-arm Panel families; supply per_arm_panel_families matching each arm (R138)`);
          } else {
            const expected = [...plannedPerArmPanelFamilies.values()][0]!;
            if (actualSet.join(',') !== expected.join(',')) {
              problems.push(`${receiptPrefix} panel_families (${actualSet.join(', ')}) does not match the plan's declared Panel families (${expected.join(', ')}) (R138)`);
            }
          }
        } else if (plannedPanelFamilies && actualSet.join(',') !== plannedPanelFamilies.join(',')) {
          problems.push(`${receiptPrefix} panel_families (${actualSet.join(', ')}) does not match the plan's declared Panel families (${plannedPanelFamilies.join(', ')}) (R138)`);
        }
      }
    }
  }
  if (receipt.per_arm_panel_families !== undefined) {
    if (!isRecord(receipt.per_arm_panel_families) || !Object.keys(receipt.per_arm_panel_families).length) {
      problems.push(`${receiptPrefix} per_arm_panel_families must be a non-empty map from arm name to panel family list (R138)`);
    } else {
      const byLower = new Map<string, { name: string; val: unknown }>();
      for (const [arm, val] of Object.entries(receipt.per_arm_panel_families)) {
        if (FORBIDDEN_KEYS.has(arm)) {
          problems.push(`${receiptPrefix} per_arm_panel_families uses forbidden reserved arm key "${arm}" (R138)`);
          continue;
        }
        const low = arm.toLowerCase();
        if (byLower.has(low)) problems.push(`${receiptPrefix} per_arm_panel_families has duplicate entries for arm "${arm}" (R138)`);
        else byLower.set(low, { name: arm, val });
      }
      for (const arm of arms) {
        if (!byLower.has(arm.toLowerCase())) problems.push(`${receiptPrefix} per_arm_panel_families is missing arm "${arm}" (R138)`);
      }
      for (const [key, { name, val }] of byLower.entries()) {
        if (pilotArmSet.size && !pilotArmSet.has(key)) {
          problems.push(`${receiptPrefix} per_arm_panel_families has unknown arm "${name}" not in pilot arms (R138)`);
          continue;
        }
        const armJudge = plannedPerArmJudges.get(key) ?? topJudge;
        problems.push(...panelFamiliesProblems(val, armJudge, `${receiptPrefix} per_arm_panel_families["${name}"]`));
        const plannedArmPanel = plannedPerArmPanelFamilies.get(key);
        if (plannedArmPanel && Array.isArray(val)) {
          const actualArmSet = canonicalPanelSet(val as string[]);
          if (actualArmSet && actualArmSet.join(',') !== plannedArmPanel.join(',')) {
            problems.push(`${receiptPrefix} per_arm_panel_families["${name}"] (${actualArmSet.join(', ')}) does not match the plan's declared Panel families (${plannedArmPanel.join(', ')}) (R138)`);
          }
        }
      }
    }
  }

  problems.push(...validateJudgeEvidence(receipt, bounds, receiptPrefix, { requireEvidence: true, checkMaxGapAgainstPlan: true }));
  return problems;
}

/** The problems that only warn: how a plan or report is worded, and a pilot or half-way look that can be added or explained
 *  later. Each pattern is matched from the start of the message. Every other problem still fails the check: spending limits
 *  and receipts, the judge check, Stage 0, a missing or unreadable plan, and anything new that is not listed here. */
const WARN_ONLY = [
  /^"## Eval loop" Size must be /,
  /^a quick look's three-line plan has no "(?:Question|Decision):" field /,
  /^no "## What the result changes" section /,
  /^"## Pilot" arm "[^"]*": the pilot cap \$[\d.]+ must be above \$0 and at most a tenth of /,
  /^"## Pilot" does not say how the pilot shows "(?:part under test ran|tasks can be supplied)" /,
  /^the plan is above \$\d+ paid but has no "## Interim look" section/,
  /^"## Interim look" /,
  /^no "- \*\*Settled:\*\*" line /,
];
export const warnsOnly = (problem: string): boolean => WARN_ONLY.some((re) => re.test(problem));

/** Problems with a new run's results: the Settled line in report.md and, with spend, the cost lines in spend-internal.md. */
export function resultsProblems(folder: string, cwd: string, spend: boolean): PracticeProblem[] {
  const report = join(folder, 'report.md');
  if (!existsSync(join(cwd, report))) return [];
  const out: PracticeProblem[] = [];
  const id = folder;
  if (!present(fields(clean(readFileSync(join(cwd, report), 'utf8')).split('\n')).get('settled'))) {
    out.push({ id, file: report, problem: 'no "- **Settled:**" line naming the ship-or-kill call this result settled, or "none"' });
  }
  if (!spend) return out;
  const file = join(folder, 'spend-internal.md');
  if (!existsSync(join(cwd, file))) return [...out, { id, file, problem: 'missing: a run with a report keeps its paid and meter spend here' }];
  const f = fields(clean(readFileSync(join(cwd, file), 'utf8')).split('\n'));
  for (const name of ['Paid spend', 'Meter spend']) if (dollars(f.get(name.toLowerCase())) === null) out.push({ id, file, problem: `no "- **${name}:** $<n>" line` });
  return out;
}

/**
 * Cross-check PREREGISTRATION.md "## Eval loop" Paid budget against every sibling `prereg-harbor*.json` file's
 * `cap_usd` (covering base, amendment, extension, and per-shard Harbor plans) so amendments raising the Harbor cap
 * (especially past the $500 Interim look / Cost projection threshold) cannot drift past the Markdown header check.
 * Fails closed when any sibling Harbor JSON exists and Paid budget is missing or unparseable.
 */
export function harborCapProblems(text: string, folder: string, cwd: string): string[] {
  const folderPath = resolve(cwd, folder);
  let names: string[];
  try {
    names = readdirSync(folderPath).filter((n) => /^prereg-harbor.*\.json$/.test(n)).sort();
  } catch {
    return [];
  }
  if (!names.length) return [];
  const budget = dollars(fields(sections(text).get('eval loop') ?? []).get('paid budget'));
  const problems: string[] = [];
  if (budget === null) {
    problems.push(`sibling ${names.join(', ')} requires a numeric "## Eval loop" Paid budget (e.g. $500) for cap_usd cross-checking`);
  }
  for (const name of names) {
    const resolved = resolveFileInFolder(cwd, folder, name);
    if (resolved.kind !== 'ok') {
      problems.push(`sibling ${name} is invalid or symlinked`);
      continue;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(resolved.file, 'utf8')); }
    catch {
      problems.push(`sibling ${name} is not valid JSON`);
      continue;
    }
    if (!isRecord(parsed)) {
      problems.push(`sibling ${name} is not a JSON object`);
      continue;
    }
    const capUsd = parsed.cap_usd;
    if (!isFiniteNumber(capUsd) || capUsd < 0) {
      problems.push(`sibling ${name} has no valid non-negative numeric cap_usd`);
      continue;
    }
    if (budget !== null && capUsd > budget + 0.005) {
      problems.push(`sibling ${name} sets cap_usd $${capUsd}, above "## Eval loop" Paid budget $${budget}; update Paid budget (and any >$${INTERIM_LOOK_ABOVE_USD} Interim look / Cost projection sections) before amending above it`);
    }
  }
  return problems;
}

export function readGrandfathered(cwd = process.cwd()): Set<string> {
  const bytes = readFileSync(join(cwd, GRANDFATHERED_PATH));
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (sha !== GRANDFATHERED_SHA256) {
    throw new Error(`${GRANDFATHERED_PATH} has sha256 ${sha}, not the pinned ${GRANDFATHERED_SHA256}. The grandfather list is frozen: a new preregistration states the eval-loop practices instead of joining it.`);
  }
  return new Set((JSON.parse(bytes.toString('utf8')) as { experiments: string[] }).experiments);
}

/** The UTC date a preregistration froze: the committer date of the commit on origin/main's first-parent line that added
 *  it, so a squash merge or a merge commit dates it at the merge, never at a branch commit. A plan not yet committed, or
 *  not yet on origin/main, freezes no earlier than today, so a pull request that waits across a rule change is checked by
 *  the rule it will merge under. A clone with no origin/main (the public export) reads HEAD's first-parent line. */
export function freezeDate(path: string, cwd = process.cwd(), now = new Date()): string {
  const run = (args: string[]): string | null => {
    try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
  };
  const ref = run(['rev-parse', '--verify', '--quiet', 'origin/main']) !== null ? 'origin/main' : 'HEAD';
  const added = (run(['log', ref, '--first-parent', '--diff-filter=A', '--no-renames', '--format=%cI', '--', path]) ?? '').split('\n').filter(Boolean).pop();
  return added ? new Date(added).toISOString().slice(0, 10) : todayUtc(now);
}

export function checkPractices(entries: ManifestEntry[], cwd = process.cwd(), opts: { spend: boolean; grandfathered?: Set<string>; frozen?: (path: string) => string }): PracticesResult {
  const old = opts.grandfathered ?? readGrandfathered(cwd);
  const isMd = (e: ManifestEntry) => e.preregistration.endsWith(".md");
  const folderOf = (e: ManifestEntry) => dirname(e.preregistration);
  const oldFolders = new Set(entries.filter(e => old.has(e.id)).map(folderOf));
  const fresh = entries.filter(e => !old.has(e.id));
  const problems: PracticeProblem[] = [];
  const getFrozen = opts.frozen ?? ((path: string) => freezeDate(path, cwd));

  for (const e of fresh) {
    const folder = folderOf(e);
    if (!isMd(e)) {
      const plans = entries.filter(p => isMd(p) && folderOf(p) === folder);
      if (!plans.length) problems.push({ id: e.id, file: e.preregistration, problem: `no Markdown preregistration is registered from ${folder}, so nothing states this experiment's eval-loop practices` });
      continue;
    }
    const resolved = resolveFileInFolder(cwd, folder, e.preregistration);
    if (resolved.kind === "missing") {
      problems.push({ id: e.id, file: e.preregistration, problem: "the preregistration is missing" });
      continue;
    }
    if (resolved.kind !== "ok") {
      problems.push({ id: e.id, file: e.preregistration, problem: `preregistration path ${e.preregistration} is invalid or symlinked` });
      continue;
    }
    const frozen = getFrozen(e.preregistration);
    const text = readFileSync(resolved.file, "utf8");
    const planErrs = [
      ...planProblems(text, frozen),
      ...(frozen >= COST_PROJECTION_FROM ? receiptProblems(text, folder, cwd) : []),
      ...(frozen >= STAGE0_FROM ? stage0ReceiptProblems(text, folder, cwd, frozen) : []),
      ...(frozen >= JUDGE_PER_ARM_FROM ? judgeReceiptProblems(text, folder, cwd, frozen) : []),
      ...(frozen >= HARBOR_CAP_CROSSCHECK_FROM ? harborCapProblems(text, folder, cwd) : []),
    ];
    for (const problem of planErrs) problems.push({ id: e.id, file: e.preregistration, problem });
  }
  const folders = [...new Set(fresh.filter(isMd).map(folderOf))].filter(f => !oldFolders.has(f)).sort();
  for (const folder of folders) problems.push(...resultsProblems(folder, cwd, opts.spend));
  return { grandfathered: entries.length - fresh.length, checked: fresh.length, problems };
}
