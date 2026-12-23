#!/usr/bin/env bun
// The execution check on the guard's flags for review-proven-bugs (internal-task; plan "False alarms (guard)"). Every
// blocking finding anchored on a clean PR's changed lines (score.ts guardItems), in every arm, goes to:
//
// 1. the adjudicator, a model of another family than the model under test (GPT-6.3 Astra for Claude and particle-1
//    cells, Claude Opus 5.6 for GPT cells; llm.ts crossFamilyFor), in a sandbox with the unit repository at the PR head and
//    no network, asked to write a failing test or command (briefs/adjudicator-brief.md);
// 2. a re-run by this script in a fresh sandbox, twice: the command must exit non-zero both times;
// 3. the confirmer, a second family (Gemini 4 Neon), in another fresh sandbox with the test in place and the re-run
//    output, asked whether the failure shows the finding's problem against the repository's own docs or tests
//    (briefs/confirm-brief.md).
// Reproduced and confirmed reclassifies the clean PR as buggy, and it leaves every arm (score.ts reclassify; #669's
// Rule B, written down in advance). Anything else leaves the finding a false alarm.
//
// Sandboxes: a docker container per step, created with --network none and no environment from this process, holding a
// writable copy of the unit repository. Mined repositories are outside code, so a unit's sandbox runs on an Ubicloud VM
// that holds no tokens or keys (units.json "host", reached over ssh); a sandbox on this machine is refused unless
// --allow-local is given, which is only for the synthetic fixtures this repository ships.
//
//   bun scripts/review-proven-bugs/score/adjudicate.ts items --suite <suite.json> --sessions <f> [--sessions ...] --out <items.jsonl>
//   bun scripts/review-proven-bugs/score/adjudicate.ts run --items <items.jsonl> --units <units.json> --cells <cells.json>
//     --out <dir> --run-id <id> --lease-usd <n> --ledger <file> [--concurrency 2] [--allow-local]
// units.json: { "<unit id>": { "image": "<docker image>", "repo_dir": "<path on the docker host>", "host": "<ssh host>" | null } }.
// run writes <dir>/adjudication.jsonl (score.ts AdjudicationRow rows), <dir>/details/<n>.json, usage.ndjson, run.json.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stripArmFormatting } from './judge.ts';
import { appendDurable, crossFamilyFor, family, metered, NEON, parseModel, sha256, startProxy, stopProxy, toolLoop, type LoopResult, type Send, type ToolSpec } from './llm.ts';
import { fail, guardItems, loadSuite, readJsonl, ScoreError } from './score.ts';
import type { AdjudicationRow, Arm, CellConfig, Finding, SessionRecord, Suite } from './types.ts';

export const CONFIRMER = NEON;
export const ADJUDICATOR_BUDGET = 20;
export const CONFIRMER_BUDGET = 10;
export const COMMAND_SECONDS = 300;
export const OUTPUT_CHARS = 12_000;
const BRIEFS = join(import.meta.dir, 'briefs');

export interface Item { key: string; cell: string; arm: Arm; pass: number; unit: string; repo: string; pr: number; base: string; head: string; finding: Finding }
export interface UnitBox { image: string; repo_dir: string; host: string | null }

/** Every flag on a clean PR, with what the adjudicator needs to know about its unit. */
export function adjudicationItems(suite: Suite, sessions: SessionRecord[]): Item[] {
  const units = new Map(suite.units.map((u) => [u.id, u]));
  return guardItems(suite, sessions).map((g) => {
    const u = units.get(g.unit)!;
    return { key: g.key, cell: g.cell, arm: g.arm, pass: g.pass, unit: g.unit, repo: u.repo, pr: u.pr, base: u.base, head: u.head, finding: g.finding };
  });
}

const cut = (s: string, n = OUTPUT_CHARS) => (s.length > n ? s.slice(0, n) + '\n[cut at ' + n + ' of ' + s.length + ' characters]' : s);
const shq = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

/** A repository-relative path a model may name: no leading "/", no "..", no option-like start. */
export function safePath(p: unknown): string | null {
  const s = typeof p === 'string' ? p.trim().replace(/^\.\/+/, '') : '';
  return s && !s.startsWith('/') && !s.startsWith('-') && !s.split('/').includes('..') && !/[\x00-\x1f]/.test(s) ? s : null;
}

export interface Exec { (args: string[], input?: string, timeoutS?: number): { code: number; out: string } }

/** Runs a command on the docker host: here, or on an ssh host as one quoted remote command. No environment is passed on. */
export function hostExec(host: string | null): Exec {
  return (args, input, timeoutS = COMMAND_SECONDS + 30) => {
    const [cmd, rest] = host ? ['ssh', ['-o', 'BatchMode=yes', host, args.map(shq).join(' ')]] : [args[0]!, args.slice(1)];
    const r = spawnSync(cmd, rest, { input, encoding: 'utf8', timeout: timeoutS * 1000, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' } });
    return { code: r.status ?? (r.signal ? 124 : 1), out: (r.stdout ?? '') + (r.stderr ?? '') };
  };
}

/** The sandbox a model works in: a container with a writable copy of the unit repository in /work. */
export interface Sandbox { run(command: string): { code: number; out: string }; read(path: string): string; write(path: string, content: string): string; close(): void }

export function dockerSandbox(box: UnitBox, exec: Exec, name = 'rpb-adj-' + sha256(box.repo_dir + Math.random()).slice(0, 12)): Sandbox {
  const up = exec(['docker', 'run', '-d', '--rm', '--network', 'none', '--cpus', '2', '--memory', '4g', '--name', name, '-v', box.repo_dir + ':/src:ro', box.image, 'sleep', 'infinity'], undefined, 120);
  if (up.code !== 0) throw new Error('the sandbox did not start: ' + up.out.slice(0, 300));
  const copy = exec(['docker', 'exec', name, 'sh', '-c', 'mkdir -p /work && cp -a /src/. /work/'], undefined, 600);
  if (copy.code !== 0) { exec(['docker', 'rm', '-f', name]); throw new Error('the repository copy failed: ' + copy.out.slice(0, 300)); }
  return {
    run: (command) => exec(['docker', 'exec', '-w', '/work', name, 'timeout', String(COMMAND_SECONDS), 'sh', '-c', command]),
    read: (path) => { const r = exec(['docker', 'exec', '-w', '/work', name, 'cat', '--', path]); return r.code === 0 ? cut(r.out) : 'error: ' + r.out.slice(0, 300); },
    write: (path, content) => { const r = exec(['docker', 'exec', '-i', '-w', '/work', name, 'sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', path], content); return r.code === 0 ? 'written' : 'error: ' + r.out.slice(0, 300); },
    close: () => { exec(['docker', 'rm', '-f', name]); },
  };
}

const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, required, properties });
const nullableString = { type: ['string', 'null'] };
export const RUN: ToolSpec = { name: 'run_command', description: 'Run a shell command in /work (no network, ' + COMMAND_SECONDS + ' s limit). Returns the exit code and output.', parameters: obj({ command: { type: 'string' } }) };
export const READ: ToolSpec = { name: 'read_file', description: 'Read a file under /work.', parameters: obj({ path: { type: 'string' } }) };
export const WRITE: ToolSpec = { name: 'write_file', description: 'Write a new test file or script under /work. Never edit the project source.', parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }) };
export const SUBMIT_REPRO: ToolSpec = { name: 'submit_reproduction', description: 'Submit your result. Call it exactly once, last.', parameters: obj({ reproduced: { type: 'boolean' }, test_path: nullableString, test_content: nullableString, command: nullableString, explanation: { type: 'string' } }) };
export const SUBMIT_CONFIRM: ToolSpec = { name: 'submit_confirmation', description: 'Submit your ruling. Call it exactly once, last.', parameters: obj({ confirmed: { type: 'boolean' }, explanation: { type: 'string' } }) };

export interface Repro { reproduced: boolean; test_path: string | null; test_content: string | null; command: string | null; explanation: string }
export function validateRepro(a: Record<string, unknown>): Repro | string {
  if (typeof a.reproduced !== 'boolean') return 'reproduced must be true or false';
  const str = (k: string) => (typeof a[k] === 'string' && (a[k] as string).trim() ? (a[k] as string) : null);
  const r: Repro = { reproduced: a.reproduced, test_path: str('test_path'), test_content: str('test_content'), command: str('command'), explanation: String(a.explanation ?? '') };
  if (r.reproduced && !r.command) return 'a reproduction needs the command';
  if (r.reproduced && (r.test_path === null) !== (r.test_content === null)) return 'give both test_path and test_content, or neither';
  if (r.test_path !== null && !safePath(r.test_path)) return 'test_path is relative to /work, with no ".." and no leading "/"';
  return r;
}

function handler(sb: Sandbox, writable: boolean) {
  return async (name: string, args: Record<string, unknown>): Promise<string> => {
    if (name === RUN.name) { const r = sb.run(String(args.command ?? '')); return 'exit ' + r.code + '\n' + cut(r.out); }
    const path = safePath(args.path);
    if (!path) return 'error: the path is relative to /work, with no ".." and no leading "/"';
    if (name === READ.name) return sb.read(path);
    if (name === WRITE.name && writable) return sb.write(path, String(args.content ?? ''));
    return 'error: unknown tool';
  };
}

const findingText = (it: Item) => '=== The pull request\n' + it.repo + ' #' + it.pr + ', base ' + it.base + ', head ' + it.head + '\n\n=== The finding\n' + it.finding.file + ' lines ' + it.finding.lines[0] + '-' + it.finding.lines[1] + '\n' + stripArmFormatting(it.finding.claim) + '\n';

export interface Rerun { codes: number[]; out: string; failed_both: boolean; ran: boolean }

/** A test failure: not 0, and not the timeout (124) or a command that never ran (125 docker exec, 126 not executable, 127 not found). */
const isFailingExit = (code: number) => code !== 0 && ![124, 125, 126, 127].includes(code);

/** The adjudicator's command run twice by us in a fresh sandbox. Exit 124 (timeout) is not a reproduction. ran is false when
 *  the test file was not written or a run timed out or never started: the check did not complete. */
export function rerun(r: Repro, open: () => Sandbox): Rerun {
  const sb = open();
  try {
    const wrote = r.test_path ? sb.write(r.test_path, r.test_content!) : 'written';
    if (wrote !== 'written') return { codes: [], out: 'the test file was not written: ' + wrote, failed_both: false, ran: false };
    const runs = [sb.run(r.command!), sb.run(r.command!)];
    return { codes: runs.map((x) => x.code), out: cut(runs[0]!.out), failed_both: runs.every((x) => isFailingExit(x.code)), ran: runs.every((x) => x.code === 0 || isFailingExit(x.code)) };
  } finally { sb.close(); }
}

export interface Detail { item: Item; adjudicator: string; confirmer: string; repro: (LoopResult<Repro>) | null; rerun: Rerun | null; confirm: LoopResult<{ confirmed: boolean; explanation: string }> | null; confirm_runs: Array<{ command: string; code: number }> | null; row: AdjudicationRow }

/** The whole check on one flag. open makes a fresh sandbox for the unit; send reaches the models. */
export async function adjudicate(it: Item, modelUnderTest: string, open: () => Sandbox, send: Send, briefs = { adjudicator: readFileSync(join(BRIEFS, 'adjudicator-brief.md'), 'utf8'), confirm: readFileSync(join(BRIEFS, 'confirm-brief.md'), 'utf8') }): Promise<Detail> {
  const adjudicator = crossFamilyFor(modelUnderTest);
  if (new Set([family(modelUnderTest), family(adjudicator), family(CONFIRMER)]).size !== 3) fail(it.key + ': the model under test, adjudicator and confirmer must be three families');
  const base = { cell: it.cell, arm: it.arm, pass: it.pass, unit: it.unit, finding: it.finding.id };
  const done = (d: Omit<Detail, 'item' | 'adjudicator' | 'confirmer'>): Detail => ({ item: it, adjudicator, confirmer: CONFIRMER, ...d });
  let sb = open();
  let repro: LoopResult<Repro>;
  try {
    repro = await toolLoop(parseModel(adjudicator), send, [briefs.adjudicator, findingText(it)], { tools: [RUN, READ, WRITE], submit: SUBMIT_REPRO, budget: ADJUDICATOR_BUDGET, handle: handler(sb, true), validate: validateRepro });
  } finally { sb.close(); }
  const row = (a: AdjudicationRow['adjudicator']['outcome'], c: AdjudicationRow['confirmer']['outcome'], ranFailing?: boolean): AdjudicationRow => ({
    ...base,
    adjudicator: { model: adjudicator, outcome: a },
    confirmer: { model: CONFIRMER, outcome: c, ...(ranFailing === undefined ? {} : { ran_failing_command: ranFailing }) },
  });
  if (repro.outcome !== 'done') return done({ repro, rerun: null, confirm: null, confirm_runs: null, row: row('failed', 'not-run') });
  if (!repro.value!.reproduced) return done({ repro, rerun: null, confirm: null, confirm_runs: null, row: row('not-reproduced', 'not-run') });
  const again = rerun(repro.value!, open);
  if (!again.ran) return done({ repro, rerun: again, confirm: null, confirm_runs: null, row: row('failed', 'not-run') });
  if (!again.failed_both) return done({ repro, rerun: again, confirm: null, confirm_runs: null, row: row('not-reproduced', 'not-run') });
  sb = open();
  let confirm: LoopResult<{ confirmed: boolean; explanation: string }>;
  const confirmRuns: Array<{ command: string; code: number }> = [];
  let confirmerRanFailing = false;
  try {
    if (repro.value!.test_path && sb.write(repro.value!.test_path, repro.value!.test_content!) !== 'written') throw new Error(it.key + ': the reproduced test file could not be written for the confirmer');
    const evidence = '=== The reproduction\nTest file: ' + (repro.value!.test_path ?? '(none)') + '\n' + (repro.value!.test_content ?? '') + '\nCommand: ' + repro.value!.command + '\nIts author says: ' + repro.value!.explanation + '\n\n=== Our two runs\nexit codes ' + again.codes.join(' and ') + '\n' + again.out + '\n\nRun the failing test or command yourself with run_command in /work before confirming.\n';
    const baseHandle = handler(sb, false);
    const confirmHandle = async (name: string, args: Record<string, unknown>): Promise<string> => {
      if (name === RUN.name) {
        const command = String(args.command ?? '');
        const r = sb.run(command);
        confirmRuns.push({ command, code: r.code });
        if (isFailingExit(r.code) && command.trim() === repro.value!.command!.trim()) confirmerRanFailing = true;
        return 'exit ' + r.code + '\n' + cut(r.out);
      }
      return baseHandle(name, args);
    };
    confirm = await toolLoop(parseModel(CONFIRMER), send, [briefs.confirm, findingText(it) + '\n' + evidence], {
      tools: [RUN, READ], submit: SUBMIT_CONFIRM, budget: CONFIRMER_BUDGET, handle: confirmHandle,
      validate: (a) => {
        if (typeof a.confirmed !== 'boolean') return 'confirmed must be true or false';
        if (a.confirmed && !confirmerRanFailing) return 'cannot confirm without running a failing test or command via run_command in /work';
        return { confirmed: a.confirmed, explanation: String(a.explanation ?? '') };
      },
    });
  } finally { sb.close(); }
  const confirmOutcome: AdjudicationRow['confirmer']['outcome'] = confirm.outcome !== 'done' ? 'failed' : confirm.value!.confirmed && confirmerRanFailing ? 'confirmed' : 'not-confirmed';
  return done({ repro, rerun: again, confirm, confirm_runs: confirmRuns, row: row('reproduced', confirmOutcome, confirmerRanFailing) });
}

function main(argv: string[]): Promise<number> | number {
  const cmd = argv[0];
  const f = new Map<string, string[]>();
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--allow-local') { f.set(a, ['true']); continue; }
    f.set(a, [...(f.get(a) ?? []), argv[++i] ?? fail(a + ' needs a value')]);
  }
  const one = (k: string) => f.get(k)?.[0] ?? fail('adjudicate needs ' + k);
  if (cmd === 'items') {
    const suite = loadSuite(one('--suite'));
    const items = adjudicationItems(suite, (f.get('--sessions') ?? fail('adjudicate needs --sessions')).flatMap((p) => readJsonl<SessionRecord>(p)));
    writeFileSync(one('--out'), items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : ''));
    console.log(items.length + ' flags on clean PRs, on ' + new Set(items.map((i) => i.unit)).size + ' clean PRs');
    return 0;
  }
  if (cmd !== 'run') fail('usage: adjudicate.ts items|run ... (see the file head)');
  const items = readJsonl<Item>(one('--items'));
  const units = JSON.parse(readFileSync(one('--units'), 'utf8')) as Record<string, UnitBox>;
  const models = new Map((JSON.parse(readFileSync(one('--cells'), 'utf8')) as CellConfig[]).map((c) => [c.id, c.model]));
  for (const it of items) {
    const box = units[it.unit] ?? fail('no sandbox for unit ' + it.unit + ' in --units');
    if (!box.host && !f.has('--allow-local')) fail(it.unit + ' has no Ubicloud host; outside code runs only on a VM with no keys (--allow-local is for synthetic fixtures)');
    if (!models.has(it.cell)) fail('no cell ' + it.cell + ' in --cells');
  }
  const out = resolve(one('--out'));
  if (existsSync(out)) fail('--out ' + out + ' exists; give each run a new directory');
  mkdirSync(join(out, 'details'), { recursive: true });
  const runId = one('--run-id');
  const adjudicators = [...new Set(items.map((i) => crossFamilyFor(models.get(i.cell)!)))];
  return (async () => {
    const proxy = await startProxy({ dir: out, ledger: resolve(one('--ledger')), leaseUsd: Number(one('--lease-usd')), runId, models: [...adjudicators, CONFIRMER] });
    let usd = 0, n = 0, stopped: string | null = null, failed = 0;
    const q = items.map((it, i) => ({ it, i }));
    try {
      await Promise.all(Array.from({ length: Math.min(Number(f.get('--concurrency')?.[0] ?? 2), q.length) }, async () => {
        while (q.length && !stopped) {
          const { it, i } = q.shift()!;
          const box = units[it.unit]!;
          const key = 'adjudicate:' + runId + ':' + it.key;
          const r = await metered(proxy, 's' + ++n, key, [crossFamilyFor(models.get(it.cell)!), CONFIRMER], (send) => adjudicate(it, models.get(it.cell)!, () => dockerSandbox(box, hostExec(box.host)), send));
          usd += r.usd ?? 0;
          if (r.value) {
            appendDurable(join(out, 'adjudication.jsonl'), JSON.stringify(r.value.row));
            writeFileSync(join(out, 'details', String(i + 1).padStart(4, '0') + '.json'), JSON.stringify({ ...r.value, usd: r.usd }, null, 2) + '\n');
            if (r.value.row.adjudicator.outcome === 'failed' || r.value.row.confirmer.outcome === 'failed') failed++;
          } else failed++;
          if (r.error) stopped = 'stopped on ' + key + ': ' + r.error;
          process.stderr.write('adjudicate: ' + it.key + ': ' + (r.value ? r.value.row.adjudicator.outcome + '/' + r.value.row.confirmer.outcome : 'error') + ', $' + (r.usd ?? 0).toFixed(3) + ' (run $' + usd.toFixed(2) + ')\n');
        }
      }));
    } finally { await stopProxy(proxy); }
    writeFileSync(join(out, 'run.json'), JSON.stringify({ version: 1, run_id: runId, items: items.length, usd, failed, stopped, items_sha256: sha256(readFileSync(one('--items'))), briefs: { adjudicator: sha256(readFileSync(join(BRIEFS, 'adjudicator-brief.md'))), confirm: sha256(readFileSync(join(BRIEFS, 'confirm-brief.md'))) } }, null, 2) + '\n');
    console.log(items.length + ' flags, $' + usd.toFixed(2) + ', ' + failed + ' with a failed step' + (stopped ? '; stopped: ' + stopped : ''));
    return stopped || failed ? 3 : 0;
  })();
}

if (import.meta.main) {
  Promise.resolve().then(() => main(process.argv.slice(2))).then((c) => process.exit(c), (e) => {
    process.stderr.write('adjudicate: ' + (e as Error).message + '\n');
    process.exit(e instanceof ScoreError ? 2 : 1);
  });
}
