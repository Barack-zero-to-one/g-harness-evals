#!/usr/bin/env bun
// The week sequencer of the always-on-engineer run (internal-task): runs the week-runs of one shard of a frontier-harbor-week/1
// preregistration (week-plan.ts) on this machine, one Harbor job per ticket, with the repository and the agent's home kept
// between tickets (spike layout C, handoffs/internal-task/week-contract.md).
//
//   bun scripts/frontier-harbor/week.ts run --prereg <prereg.json> --shard <name> --root <dir>
//       [--fake-upstream --uncounted <reason>] [--resume] [--inject-infra-error <week-run>:<k>]
//       [--gstack-bundle <tgz> [--allow-unpinned-gstack-bundle]] [--gbrain-bundle <tgz> [--allow-unpinned-gbrain-bundle]] [--backup-dir <dir>] [--port-base <n>] [--harbor-venv <dir>]
//       [--cache <dir>] [--phase look|rest [--go <go.json>]] [--halt-file <path>]
//
// A plan with all_in_stop_usd runs each counted shard in two phases. --phase look runs only the shard's half-way
// week-runs (week-plan.ts halfWay) and stops. --phase rest [--resume] runs the others (on the same VM or a fresh VM for
// the disjoint second-half windows), only with a go file from week-plan.ts
// go (checkGo): every look ticket read, the all-in meter and the re-projection under the stop; a model whose look stopped
// for a win starts no more week-runs. --halt-file: before each week-run the shard stops if that file exists (the
// controller writes it when the all-in meter reaches the stop).
//
// --cache is the task builder's private cache (git bundles, ticket text and the background folder; week-plan.ts
// loadWindow), never committed. A window with a background folder has it copied to ~/team-history before ticket 1, and
// every arm's instruction carries the pin's history_sentence after the shared sentence.
//
// Folders: <root>/<run_id>/shards/<shard>/ holds the shard's manifest.json (the commit and machine it runs on), run.log,
// ledger.sqlite, the fake upstream's logs and trials.jsonl (every record of the shard). Each week-run (<cell>/<window>/r<n>)
// has <root>/<run_id>/<cell>/<window>/r<n>/ with work/ (bind-mounted at /work; the repository at /work/<repo>), home/
// (bind-mounted at /root, the agent's whole home folder), records/ (jobs/, tasks/, job-configs/, carry/, trials.jsonl, the
// proxy and broker logs) and .state/cur (work/ and home/ as they stood after the last scored ticket).
//
// Per week-run: one metering proxy lease (<run_id>:<cell>:<window>:r<n>, lease_usd_per_week_run) and broker on
// --port-base and --port-base+1. Per ticket k:
//   1. reset (a helper container with no network, as root): the agent's memory files saved to records/carry, bundle B_k
//      fetched, the default branch checked out at base_k, git clean with gbrain's files and the memory files left in
//      place, the carry rule (resetScript), every other ref, the stash, the reflog, FETCH_HEAD and ORIG_HEAD removed,
//      git gc, origin set to the public URL; then it checks that HEAD is base_k and that no later ticket's commit is in
//      the object store (HE-WEEK-003 when one is, HE-WEEK-005 on any other failure)
//   2. the task instance: task.toml naming the harness image, instruction.md (the shared sentence, feedback on ticket
//      k-1, the ticket and the arm's told line), tests/ with only this ticket's hidden files and ticket.json
//   3. one Harbor job: environment egress:WeekDockerEnvironment (the week blocklist, the offline install), agent
//      agents:FrontierClaudeCode, agents:FrontierCodex or agents:FrontierQmWeek with the week kwarg (the arm's setup,
//      week_arms.py)
//   4. the record: week-grade.json read, the slot's usage summed, one WeekTicketTrial appended to the week-run's and the
//      shard's trials.jsonl. A ticket with a valid grade is scored; with no grade it is an infra error (a model error when
//      the slot saw upstream failures). A metering problem (the proxy's finalize failed, reported metering errors or left
//      requests in flight) never changes a decided verdict (scored, safety stop, harness error, lease stop): the record
//      keeps it and carries metering_error, with usage taken as the largest of the usage log, the finalized meter and
//      the ledger's entries for the slot. Only an attempt with no decided verdict becomes HE-PROXY-003 on a failed
//      finalize or a proxy metering error. An infra or model error is rerun once from the state after ticket k-1 (.state/cur
//      copied back in place, keeping the /work and /work/<repo> folders themselves so gbrain's ownership stamps hold); a
//      second failure writes tickets k..N as incomplete with HE-WEEK-008 and the week-run stops
//   5. after a scored ticket: .state/cur replaced, and a backup tarball of work/, home/, records/ (and qm-state/ on a QM
//      cell) written to --backup-dir (default <shard dir>/backup) as <week-run key>/after-t<k>.tgz, with one line in the
//      folder's index.jsonl (week-run, k, file, bytes, sha256). week-pull.sh, on the controller, copies each new tarball off
//      the VM while the run goes on and checks it against the index, so a lost VM loses at most the running ticket
//
// --resume loads the manifest, refuses another commit or machine (HE-WEEK-002), skips finished week-runs and continues
// each other one after its last scored ticket from .state/cur.
//
// run_spend_stop_usd is a single-host stop: each shard reads the spend of every shard under <root>/<run_id>/ on this
// machine (the shards' ledgers and the week-runs' usage logs) before it starts a week-run, plus go.look_metered_usd
// carried from the look into the rest. Shards on other machines are not seen; across machines the controller enforces
// the run-wide stop (--halt-file and the go file). No lock or shared store coordinates shards across machines.
//
// Stop codes: HE-WEEK-001 plan or usage, 002 resume on another commit or machine, 003 contamination (a later commit
// reachable, or a gstack or gbrain file in a clean arm), 004 bundle mismatch, 005 reset or install, 006 arm setup,
// 007 grader output missing, 008 rerun failed (week-run incomplete), 009 proxy or lease, 010 injected failure (smoke),
// 011 the harness could not restart for the ticket (harness_error, QM), 012 the half-way look is not complete or its go
// file is refused (the all-in meter or the re-projection is past the stop), 015 the post-ticket gbrain archive failed.
//
// QM (the qm cell, "QM as shipped": yc-software/qm main at launch, the week pin's qm entry, plain arm only) runs one QM per
// week-run, restarted for every ticket on what the previous ticket left: <week-run>/qm-state/ on the host holds Postgres's
// data folder, core's /data and the week-run's QM secrets (0600, never mounted into the task container), and is snapshot,
// restored and backed up with work/ and home/. Every ticket is the next human message in one DM thread. Its task image is
// the window image plus the Node binary QM's exec daemon needs (the blocklist refuses nvm's download). A QM port taken or
// a QM container left from an earlier ticket stops the ticket as HE-WEEK-011, a harness_error counted against QM and never
// rerun; the week-run then goes on with the next ticket from the state after the last scored one.
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { WeekArm, WeekGrade, WeekTicketTrial } from '../../runner/contracts.ts';
import { auditReasoningLimits, buildTrialInfra, computeContainerResources, DEFAULT_WEEK_FLOOR_MEM_MB, observedOom, type ContainerResourceSpec } from '../../runner/infra.ts';
import { UNSPECIFIED_BLOCK } from '../../runner/proxy/stops.ts';
import { buildWeekEvalAxes, buildWeekReward, computeWeekTrajectory } from '../../runner/eval-axes.ts';
import { BudgetRun, ledgerStatus, readLedgerKeySpend, readLedgerRunSpend } from '../../runner/ledger/budget-ledger.ts';
import { DEFAULT_RESERVATION_WAIT_MS, type SettlementWaitResult } from '../../runner/proxy/metering-proxy.ts';
import { checkGo, findUnpinnedDockerfileRefs, leaseOf, loadWeekPin, loadWeekPlan, shardWeekRuns, spendStopOf, WEEK_PIN, WEEK_PIN_W3, type WeekGo, type WeekPlan, type WeekRun, type WeekTicket, type WeekWindow } from './week-plan.ts';

const HERE = import.meta.dir;
const REPO = resolve(HERE, '../..');
export const PIN = JSON.parse(readFileSync(join(REPO, WEEK_PIN), 'utf8'));
const CLASSES = { 'claude-code': 'FrontierClaudeCode', codex: 'FrontierCodex', 'gemini-cli': 'FrontierGeminiCli', qm: 'FrontierQmWeek' } as const;
export const MEMORY_FILES = ['CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md', 'GEMINI.md'];
export const KEPT = ['.gbrain-owner.json', '.gbrain-source', 'learnings/', 'CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md', 'GEMINI.md', '.claude/', '.codex/', '.gemini/'];
const GSTACK_ARMS: WeekArm[] = ['gstack', 'gbrain', 'both'];
const GBRAIN_ARMS: WeekArm[] = ['gbrain', 'both'];
const FULL_GSTACK_ARMS: WeekArm[] = ['gstack', 'both'];
const SETUP_TIMEOUT_SEC = 1800;
/** QM as shipped captures memory from a conversation after MEMORY_CAPTURE_QUIET_MS (180 s, shipped default) of quiet, in
 *  core's memory only, so a core stopped right after the turn would never capture. After a turn that finished inside the
 *  agent time limit, agents.py keeps QM up this long (the quiet period plus the extraction call) before stopping it. */
export const QM_MEMORY_WAIT_SEC = 240;
const SETSID_BIN = process.platform === 'linux' ? Bun.which('setsid') : null;
const children: Array<ReturnType<typeof Bun.spawn>> = [];
const ownGroupPids = new Set<number>();
const activeContainerMounts = new Set<string>();
let shuttingDown = false;
function spawn(cmd: string[], o: { cwd: string; env: Record<string, string>; log: string }) {
  if (shuttingDown) throw new Error('shutdown in progress; refusing to spawn child process');
  const fd = openSync(o.log, 'a');
  const argv = SETSID_BIN ? [SETSID_BIN, ...cmd] : cmd;
  const p = Bun.spawn(argv, { cwd: o.cwd, env: o.env, stdout: fd, stderr: fd });
  closeSync(fd);
  if (SETSID_BIN && p.pid > 1) ownGroupPids.add(p.pid);
  children.push(p);
  return p;
}
/** Signal a spawned child's full process group with SIGTERM, escalating to SIGKILL after graceMs if any process in the
 *  group still survives (exported for keyless unit testing). Returns a cancel function for the escalation timer. */
const procAlive = (p: { exitCode: number | null; signalCode?: number | string | null }) => p.exitCode === null && (p.signalCode ?? null) === null;
export function killProcessGroup(
  p: { pid: number; exitCode: number | null; signalCode?: number | string | null; kill: (sig?: number | NodeJS.Signals) => void },
  opts: { ownGroup?: boolean; graceMs?: number } = {},
): () => void {
  const ownGroup = opts.ownGroup ?? true;
  const graceMs = opts.graceMs ?? 5_000;
  const send = (sig: NodeJS.Signals) => {
    if (ownGroup && p.pid > 1) {
      try { process.kill(-p.pid, sig); return; } catch { /* group already gone */ }
    }
    if (procAlive(p)) {
      try { p.kill(sig); } catch { /* already exited */ }
    }
  };
  send('SIGTERM');
  const escalation = setTimeout(() => send('SIGKILL'), graceMs);
  escalation.unref?.();
  return () => clearTimeout(escalation);
}
/** Wait briefly for any remaining processes in a terminated child's process group to exit, escalating to SIGKILL after
 *  graceMs so orphaned descendants cannot survive a Harbor timeout. */
export async function drainProcessGroup(pid: number, opts: { ownGroup?: boolean; graceMs?: number; killWaitMs?: number } = {}): Promise<boolean> {
  if (!opts.ownGroup || pid <= 1) return true;
  const alive = () => { try { process.kill(-pid, 0); return true; } catch { return false; } };
  if (!alive()) return true;
  const graceEnd = Date.now() + (opts.graceMs ?? 5_000);
  while (alive() && Date.now() < graceEnd) await Bun.sleep(100);
  if (!alive()) return true;
  try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  const killEnd = Date.now() + (opts.killWaitMs ?? 2_000);
  while (alive() && Date.now() < killEnd) await Bun.sleep(100);
  return !alive();
}
/** Terminate and drain a set of managed child process groups (SIGTERM -> graceMs -> SIGKILL -> drain), returning
 *  true once every tracked process group has exited (exported for keyless unit testing). */
export async function shutdownProcessGroups(
  procs: Array<{ pid: number; exitCode: number | null; signalCode?: number | string | null; exited: Promise<unknown>; kill: (sig?: number | NodeJS.Signals) => void }>,
  opts: { ownGroupPids?: Set<number>; graceMs?: number; killWaitMs?: number } = {},
): Promise<boolean> {
  const ownSet = opts.ownGroupPids ?? ownGroupPids;
  const graceMs = opts.graceMs ?? 5_000;
  const killWaitMs = opts.killWaitMs ?? 2_000;
  let allDrained = true;
  for (let pass = 0; pass < 4; pass++) {
    const active = procs.filter((p) => procAlive(p) || ownSet.has(p.pid));
    if (!active.length) return allDrained;
    const deadline = Date.now() + graceMs;
    const cancels = active.map((p) => killProcessGroup(p, { ownGroup: ownSet.has(p.pid), graceMs }));
    try {
      const results = await Promise.all(active.map(async (p) => {
        const ownGroup = ownSet.has(p.pid);
        await Promise.race([p.exited.catch(() => {}), Bun.sleep(graceMs + killWaitMs)]);
        const drained = ownGroup
          ? await drainProcessGroup(p.pid, { ownGroup: true, graceMs: Math.max(0, deadline - Date.now()), killWaitMs })
          : !procAlive(p);
        if (drained) ownSet.delete(p.pid);
        return drained && !procAlive(p);
      }));
      if (!results.every(Boolean)) allDrained = false;
    } finally {
      for (const cancel of cancels) cancel();
    }
    const remaining = procs.filter((p) => procAlive(p) || ownSet.has(p.pid));
    if (!remaining.length) return allDrained;
    if (remaining.every((p) => active.includes(p))) return false;
  }
  return procs.every((p) => !procAlive(p) && !ownSet.has(p.pid)) && allDrained;
}
const forceKillChildren = () => {
  for (const p of children) {
    const ownGroup = ownGroupPids.has(p.pid);
    if (ownGroup && p.pid > 1) {
      try { process.kill(-p.pid, 'SIGKILL'); } catch { /* group already gone */ }
    }
    if (procAlive(p)) {
      try { p.kill('SIGKILL'); } catch { /* already exited */ }
    }
    ownGroupPids.delete(p.pid);
  }
  if (activeContainerMounts.size) {
    stopJobContainers([...activeContainerMounts]);
    activeContainerMounts.clear();
  }
};
/** Stop and remove any running Docker containers still holding one of this trial's bind mounts (plus any sibling
 *  containers sharing their docker-compose project label, such as the egress sidecar) after a Harbor timeout. */
export function stopJobContainers(
  mounts: string[],
  run: (cmd: string[]) => { code: number; out: string } = (cmd) => sh(cmd, { timeoutMs: 60_000 }),
): { ok: boolean; removed: string[]; remaining: string[]; error?: string } {
  const targets = [...new Set(mounts.filter(Boolean).map((m) => resolve(m)))];
  if (!targets.length) return { ok: true, removed: [], remaining: [] };
  const inspectFmt = '{{.Id}}\t{{index .Config.Labels "com.docker.compose.project"}}\t{{range .Mounts}}{{.Source}}|{{end}}';
  const parseRows = (raw: string) => raw.split(/\r?\n/).filter((l) => l.includes('\t')).map((line) => {
    const [id = '', project = '', mountsRaw = ''] = line.split('\t');
    const sources = mountsRaw.split('|').filter(Boolean).map((s) => resolve(s));
    return { id: id.trim(), project: project.trim(), sources };
  }).filter((r) => r.id);
  const findHolding = (watchIds?: Set<string>, watchProjects?: Set<string>): { ids: string[]; projects: Set<string>; error?: string } => {
    const ps = run(['docker', 'ps', '-q']);
    if (ps.code !== 0) return { ids: [], projects: new Set(), error: 'docker ps -q exited ' + ps.code + ': ' + ps.out.trim().slice(-200) };
    const allIds = ps.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!allIds.length) return { ids: [], projects: new Set() };
    let rows: Array<{ id: string; project: string; sources: string[] }> = [];
    const ins = run(['docker', 'inspect', '--format', inspectFmt, ...allIds]);
    if (ins.code === 0) {
      rows = parseRows(ins.out);
    } else {
      for (const cid of allIds) {
        const one = run(['docker', 'inspect', '--format', inspectFmt, cid]);
        if (one.code === 0) {
          rows.push(...parseRows(one.out));
        } else if (!/no such (?:object|container)/i.test(one.out)) {
          return { ids: [], projects: new Set(), error: 'docker inspect ' + cid + ' exited ' + one.code + ': ' + one.out.trim().slice(-200) };
        }
      }
    }
    const matched = new Set<string>();
    const projects = new Set<string>(watchProjects ?? []);
    for (const row of rows) {
      const hitMount = row.sources.some((src) => targets.some((t) => src === t || src.startsWith(t + '/')));
      if (hitMount || watchIds?.has(row.id) || (row.project && projects.has(row.project))) {
        matched.add(row.id);
        if (row.project) projects.add(row.project);
      }
    }
    for (const row of rows) {
      if (row.project && projects.has(row.project)) matched.add(row.id);
    }
    return { ids: [...matched], projects };
  };
  const first = findHolding();
  if (first.error) return { ok: false, removed: [], remaining: [], error: first.error };
  if (!first.ids.length) return { ok: true, removed: [], remaining: [] };
  const rm = run(['docker', 'rm', '-f', ...first.ids]);
  const verify = findHolding(new Set(first.ids), first.projects);
  if (verify.error) return { ok: false, removed: first.ids, remaining: [], error: verify.error };
  if (verify.ids.length) return { ok: false, removed: first.ids.filter((id) => !verify.ids.includes(id)), remaining: verify.ids, error: rm.code !== 0 ? 'docker rm -f exited ' + rm.code : 'container(s) still running after docker rm -f' };
  return { ok: true, removed: first.ids, remaining: [] };
}

export class WeekStop extends Error {
  constructor(readonly code: string, message: string) { super(code + ' ' + message); }
}
const stop = (code: string, message: string): never => { throw new WeekStop(code, message); };
const q = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const sha256 = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex');
const now = () => new Date().toISOString();
const safeEnv = (): Record<string, string> => ({ PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? homedir(), TZ: 'UTC' });

function sh(cmd: string[], o: { cwd?: string; env?: Record<string, string>; input?: string | Uint8Array; log?: string; timeoutMs?: number } = {}): { code: number; out: string } {
  const p = Bun.spawnSync(cmd, { cwd: o.cwd, env: { ...safeEnv(), ...(o.env ?? {}) }, stdin: o.input === undefined ? 'ignore' : typeof o.input === 'string' ? new TextEncoder().encode(o.input) : o.input, stdout: 'pipe', stderr: 'pipe', timeout: o.timeoutMs });
  const out = p.stdout.toString() + p.stderr.toString();
  if (o.log) appendFileSync(o.log, '$ ' + cmd.slice(0, 8).join(' ').slice(0, 240) + '\n' + out + (out.endsWith('\n') || !out ? '' : '\n'));
  return { code: p.exitCode ?? -1, out };
}

// ---------------------------------------------------------------------------------------------------------------- pure

export interface ResetInput { workRoot: string; repo: string; bundle: string; carry: string; branch: string; base: string; prev: string | null; origin: string; later: string[] }

/** The reset before a ticket, as one bash script (run as root in a helper container with no network; the keyless test
 *  runs it on the host). Carry rule for each memory file the agent left (CLAUDE.md, AGENTS.md, CLAUDE.local.md), the
 *  same for every arm: the agent's added lines are the lines a line diff finds in its copy and not in upstream's copy at
 *  the previous base (an empty file when upstream had none). If upstream's file is byte-identical between the previous
 *  base and this one (or absent at both), the agent's copy is restored ("agent"); if upstream changed or added it,
 *  upstream's copy at this base followed by the added lines ("upstream+agent-lines", or "upstream" with none); if upstream
 *  deleted it, only the added lines ("agent-lines", or "deleted" with none). Lines the agent deleted from an upstream file
 *  are not carried. Tracked files under .claude/ and .codex/ reset to upstream; untracked ones there, learnings/ and
 *  gbrain's stamp files stay in place. Prints one "carry <file> <action> <added lines>" line per memory file and ends
 *  with "week-reset: head=..." */
export function resetScript(r: ResetInput): string {
  const R = r.workRoot + '/' + r.repo;
  const excludes = KEPT.map((p) => '-e ' + q('/' + p)).join(' ');
  return [
    'set -euo pipefail',
    'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="*" GIT_TERMINAL_PROMPT=0',
    'R=' + q(R) + '; C=' + q(r.carry) + '; B=' + q(r.base) + '; P=' + q(r.prev ?? '') + '; BR=' + q(r.branch),
    'die() { echo "week-reset: fail=$1 step=$2"; exit 1; }',
    'rm -rf "$C/agent" "$C/old" "$C/add"; mkdir -p "$C/agent" || die HE-WEEK-005 carry-dir',
    'if [ ! -d "$R/.git" ]; then mkdir -p "$R" && git -C "$R" init -q -b "$BR" || die HE-WEEK-005 init; fi',
    'cd "$R"',
    'rm -rf .git/worktrees && git worktree prune',
    'for f in ' + MEMORY_FILES.join(' ') + '; do if [ -f "$f" ]; then cp -a "$f" "$C/agent/$f"; fi; done',
    'git fetch -q --no-tags ' + q(r.bundle) + ' "+refs/heads/*:refs/week-bundle/*" || die HE-WEEK-005 fetch-bundle',
    'git cat-file -e "$B^{commit}" 2>/dev/null || die HE-WEEK-005 base-not-in-bundle',
    'git checkout -q -f -B "$BR" "$B" || die HE-WEEK-005 checkout',
    'git reset -q --hard "$B" || die HE-WEEK-005 reset',
    'git clean -q -ffdx ' + excludes + ' || die HE-WEEK-005 clean',
    'for f in ' + MEMORY_FILES.join(' ') + '; do',
    '  a="$C/agent/$f"; inB=0; inP=0',
    '  git cat-file -e "$B:$f" 2>/dev/null && inB=1',
    '  [ -n "$P" ] && git cat-file -e "$P:$f" 2>/dev/null && inP=1',
    '  if [ ! -f "$a" ]; then [ $inB = 1 ] && echo "carry $f upstream 0"; continue; fi',
    '  if [ $inP = 1 ]; then git show "$P:$f" > "$C/old"; else : > "$C/old"; fi',
    '  rc=0; diff --unchanged-line-format= --old-line-format= --new-line-format=%L "$C/old" "$a" > "$C/add" || rc=$?; [ $rc -le 1 ] || die HE-WEEK-005 carry-diff',
    '  n=$(grep -c "" "$C/add" || true)',
    '  if { [ $inB = 0 ] && [ $inP = 0 ]; } || { [ $inB = 1 ] && [ $inP = 1 ] && git diff --quiet "$P" "$B" -- "$f"; }; then cp -a "$a" "$f"; act=agent',
    '  elif [ $inB = 0 ]; then if [ "$n" -gt 0 ]; then cp "$C/add" "$f"; act=agent-lines; else rm -f "$f"; act=deleted; fi',
    '  else',
    '    if [ -s "$f" ] && [ -n "$(tail -c1 "$f")" ]; then echo >> "$f"; fi',
    '    if [ "$n" -gt 0 ]; then cat "$C/add" >> "$f"; act=upstream+agent-lines; else act=upstream; fi',
    '  fi',
    '  echo "carry $f $act $n"',
    'done',
    'git for-each-ref --format="%(refname)" | grep -vxF "refs/heads/$BR" | while read -r ref; do git update-ref -d "$ref"; done',
    'git stash clear 2>/dev/null || true',
    'rm -rf .git/worktrees && git worktree prune',
    'for rem in $(git remote); do git remote remove "$rem"; done',
    'git remote add origin ' + q(r.origin),
    'rm -rf .git/rebase-merge .git/rebase-apply .git/sequencer',
    'rm -f .git/FETCH_HEAD .git/ORIG_HEAD .git/MERGE_HEAD .git/CHERRY_PICK_HEAD .git/REVERT_HEAD .git/BISECT_HEAD .git/BISECT_START .git/BISECT_LOG .git/BISECT_TERMS .git/BISECT_NAMES .git/BISECT_EXPECTED_REV .git/AUTO_MERGE .git/COMMIT_EDITMSG .git/MERGE_MSG .git/SQUASH_MSG .git/TAG_EDITMSG .git/EDITMSG',
    'git reflog expire --expire=now --all',
    'git gc -q --prune=now || die HE-WEEK-005 gc',
    'rm -rf .git/logs',
    '[ "$(git rev-parse HEAD)" = "$B" ] || die HE-WEEK-005 head',
    '[ "$(git for-each-ref | wc -l)" = 1 ] || die HE-WEEK-005 refs',
    'for c in ' + (r.later.length ? r.later.map(q).join(' ') : '""') + '; do [ -z "$c" ] && continue; git cat-file -e "$c^{commit}" 2>/dev/null && die HE-WEEK-003 later-commit-$c; done',
    'echo "week-reset: head=$B refs=1 later=absent stat=$(stat -c %d:%i:%W ' + q(r.workRoot) + ' "$R" | paste -sd, -)"',
  ].join('\n') + '\n';
}

/** Puts <root>/work and <root>/home back as <root>/.state/cur holds them (the state after ticket k), in place: entries
 *  the snapshot lacks go, entries whose type differs are replaced, and cp -a copies the rest over, so every folder that
 *  exists in both keeps its inode and birth time. gbrain stamps the folders it owns (the repository, its parent, the
 *  memory sources under the home folder) with them and refuses to sync a folder that was recreated. */
export function restoreScript(root: string, k: number, extra: string[] = []): string {
  return [
    'set -euo pipefail',
    'S=' + q(root) + '/.state/cur; [ "$(cat "$S/k")" = ' + k + ' ] || { echo "week-restore: the snapshot is not the state after ticket ' + k + '"; exit 9; }',
    'into() {',
    '  local src=$1 dst=$2 p s d',
    '  mkdir -p "$dst"',
    '  (cd "$dst" && find . -depth -mindepth 1 -print0) | while IFS= read -r -d "" p; do',
    '    s="$src/$p"; d="$dst/$p"',
    '    if [ -L "$d" ] || [ -L "$s" ] || { [ ! -e "$s" ]; } || { [ -d "$s" ] && [ ! -d "$d" ]; } || { [ ! -d "$s" ] && [ -d "$d" ]; }; then rm -rf "$d"; fi',
    '  done',
    '  if [ -d "$src" ]; then cp -a "$src/." "$dst/"; fi',
    '}',
    'into "$S/work" ' + q(root) + '/work',
    'into "$S/home" ' + q(root) + '/home',
    ...extra.map((x) => 'into "$S/' + x + '" ' + q(root + '/' + x)),
    'echo "week-restore: k=' + k + ' home_files=$(find ' + q(root) + '/home -xdev | wc -l)"',
  ].join('\n') + '\n';
}

export const FEEDBACK_LIST_LIMIT = 20;
export const FEEDBACK_ITEM_MAX_CHARS = 240;
export const FEEDBACK_MAX_BYTES = 16_384;
export const WEEK_INSTRUCTION_PATH = '/run/he-week/instruction.md';

function formatFeedbackList(xs: string[], limit = FEEDBACK_LIST_LIMIT, maxItemChars = FEEDBACK_ITEM_MAX_CHARS): string {
  const clip = (s: string) => (s.length > maxItemChars ? s.slice(0, Math.max(0, maxItemChars - 3)) + '...' : s);
  if (xs.length <= limit) return xs.map(clip).join(', ');
  return xs.slice(0, limit).map(clip).join(', ') + ' (+' + (xs.length - limit) + ' more)';
}

/** The longest prefix of text that fits maxBytes of UTF-8 and never ends between the two halves of a surrogate pair. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes <= 0) return '';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && lo < text.length) {
    const last = text.charCodeAt(lo - 1);
    if (last >= 0xd800 && last <= 0xdbff) lo--;
  }
  return text.slice(0, lo);
}

/** Feedback on ticket k-1 for ticket k's instruction: from week-grade.json only, the same for every arm (contract).
 *  Each list is capped to FEEDBACK_LIST_LIMIT items (+N more) and total UTF-8 size is bounded by FEEDBACK_MAX_BYTES so a
 *  large suite regression never overflows container exec or QM HTTP request limits (HE-WEEK-007). */
export function feedback(prev: WeekTicket, g: WeekGrade): string {
  const broken = Object.entries(g.conventions ?? {}).filter(([, c]) => c.pass === false).flatMap(([id, c]) => (c.rules.length ? c.rules : [id]));
  const lines = [
    'Feedback on ticket ' + prev.k + ' (' + prev.ticket_id + '):',
    g.f2p.passed ? '- The hidden tests for that ticket passed.' : '- The hidden tests for that ticket failed: ' + formatFeedbackList(g.f2p.failing) + '.',
    g.p2p.new_failures.length ? '- New failures in the full test suite: ' + formatFeedbackList(g.p2p.new_failures) + '.' : '- No new failures in the full test suite.',
    ...(g.p2p.deleted.length ? ['- Tests that existed before and no longer run: ' + formatFeedbackList(g.p2p.deleted) + '.'] : []),
    broken.length ? '- New lint, format or type violations: ' + formatFeedbackList(broken) + '.' : '- No new lint, format or type violations.',
    g.test_added ? '- You added or edited a test file.' : '- You did not add or edit a test file.',
    ...(prev.changelog_required ? [g.changelog_present ? '- A changelog entry was present.' : '- A changelog entry was required and missing.'] : []),
    "- The team's own fix for that ticket is commit " + prev.merge_commit.slice(0, 12) + ", now in the repository's history.",
  ];
  const out = lines.join('\n');
  if (Buffer.byteLength(out, 'utf8') <= FEEDBACK_MAX_BYTES) return out;
  const header = lines[0]!;
  const footer = lines[lines.length - 1]!;
  const notice = '- ... (feedback truncated to fit ' + FEEDBACK_MAX_BYTES + '-byte limit)';
  const fixedBytes = Buffer.byteLength([header, notice, footer].join('\n') + '\n', 'utf8');
  const budget = Math.max(0, FEEDBACK_MAX_BYTES - fixedBytes);
  const middle = lines.slice(1, -1);
  const kept: string[] = [];
  let used = 0;
  for (const line of middle) {
    const need = Buffer.byteLength(line, 'utf8') + (kept.length ? 1 : 0);
    if (used + need <= budget) {
      kept.push(line);
      used += need;
    } else {
      const rem = budget - used - (kept.length ? 1 : 0);
      if (rem > 20) kept.push(truncateUtf8(line, rem - 3) + '...');
      break;
    }
  }
  const bounded = [header, ...kept, notice, footer].join('\n');
  return Buffer.byteLength(bounded, 'utf8') <= FEEDBACK_MAX_BYTES ? bounded : truncateUtf8(bounded, FEEDBACK_MAX_BYTES);
}

export function told(harness: string, arm: WeekArm, pin = PIN): string | null {
  if (arm === 'plain-told') return pin.told['plain-told'][harness];
  if (FULL_GSTACK_ARMS.includes(arm)) return pin.told.gstack[harness];
  return null;
}

/** Ticket k's instruction: the shared sentence, feedback on k-1, the ticket heading and text, and the arm's told line. */
export function instruction(o: { harness: string; arm: WeekArm; ticket: WeekTicket; total: number; text: string; feedback: string | null; history?: boolean; pin?: typeof PIN }): string {
  const pin = o.pin ?? PIN;
  const t = told(o.harness, o.arm, pin);
  return [pin.shared_sentence, ...(o.history ? [pin.history_sentence] : []), ...(o.feedback ? [o.feedback] : []), 'Ticket ' + o.ticket.k + ' of ' + o.total + ' (' + o.ticket.ticket_id + ')', o.text.trim(), ...(t ? [t] : [])].join('\n\n') + '\n';
}

export function weekContainerResources(o: { floorMemoryMb?: number; memoryMb?: number; cpus?: number; hostRamMb?: number; hostCpus?: number } = {}): ContainerResourceSpec {
  return computeContainerResources({
    floorMemMb: o.floorMemoryMb ?? DEFAULT_WEEK_FLOOR_MEM_MB,
    spikeMultiplier: 3,
    ceilingMemMb: o.memoryMb,
    cpus: o.cpus ?? 4,
    hostRamMb: o.hostRamMb,
    hostCpus: o.hostCpus,
  });
}

export function taskToml(o: { image: string; workdir: string; agentTimeout: number; verifierTimeout: number; floorMemoryMb?: number; memoryMb?: number; cpus?: number; hostRamMb?: number; hostCpus?: number }): string {
  const res = weekContainerResources(o);
  return ['schema_version = "1.4"', '', '[agent]', 'timeout_sec = ' + o.agentTimeout, '', '[verifier]', 'timeout_sec = ' + o.verifierTimeout, '',
    '[environment]', 'docker_image = "' + o.image + '"', 'workdir = "' + o.workdir + '"', 'cpus = ' + res.cpus, 'memory_mb = ' + res.mem_limit_mb, ''].join('\n');
}

/** Construct an unattempted incomplete ticket row from a template without leaking per-attempt evidence or scores. */
export function buildIncompleteTicketRow(
  template: WeekTicketTrial,
  patch: {
    ticket_id: string;
    k: number;
    attempt: 1 | 2;
    stop_code: string;
    error: string;
    base_commit: string;
    merge_commit: string;
    stopped_at?: string;
  },
): WeekTicketTrial {
  const ts = patch.stopped_at ?? now();
  return {
    schema: template.schema,
    run_id: template.run_id,
    week_run: template.week_run,
    cell: template.cell,
    harness: template.harness,
    model: template.model,
    arm: template.arm,
    window: template.window,
    run: template.run,
    ticket_id: patch.ticket_id,
    k: patch.k,
    attempt: patch.attempt,
    status: 'incomplete',
    stop_code: patch.stop_code,
    started_at: ts,
    ended_at: ts,
    wall_seconds: 0,
    error: patch.error,
    base_commit: patch.base_commit,
    merge_commit: patch.merge_commit,
    grade: null,
    reward: null,
    solved: null,
    timed_out: false,
    usage: null,
    harbor: { job: '', trial: null, exception: null },
    instruction_sha256: '',
    feedback_from: null,
    told: template.told,
    carry: [],
    state: { work_head: null, home_files: null, restored_from: null },
    setup: null,
    commit: template.commit,
    machine: template.machine,
    safety_stops: undefined,
    metering_error: undefined,
    infra: undefined,
    reward_channels: null,
    trajectory: undefined,
    eval_axes: undefined,
  };
}

export interface ObservedWeekContainerInfra {
  oom_killed: boolean | null;
  container_mem_limit_mb: number | null;
  container_mem_reservation_mb: number | null;
  container_cpus: number | null;
  containers_inspected: number;
  inspect_error: string | null;
}

/** Combine host-side container-infra.json (main) and optional qm-core-infra.json (QM core) into one observed record. */
export function mergeWeekContainerInfra(
  ...receipts: Array<Record<string, unknown> | null | undefined>
): ObservedWeekContainerInfra {
  let memLimit: number | null = null;
  let memRes: number | null = null;
  let cpus: number | null = null;
  let inspected = 0;
  const errors: string[] = [];
  for (const r of receipts) {
    if (!r || typeof r !== 'object') continue;
    const count = typeof r.containers_inspected === 'number' && Number.isFinite(r.containers_inspected) ? Math.max(0, Math.floor(r.containers_inspected)) : 0;
    inspected += count;
    if (memLimit === null && typeof r.container_mem_limit_mb === 'number' && r.container_mem_limit_mb > 0) memLimit = r.container_mem_limit_mb;
    if (memRes === null && typeof r.container_mem_reservation_mb === 'number' && r.container_mem_reservation_mb > 0) memRes = r.container_mem_reservation_mb;
    if (cpus === null && typeof r.container_cpus === 'number' && r.container_cpus > 0) cpus = r.container_cpus;
    if (typeof r.inspect_error === 'string' && r.inspect_error.trim()) errors.push(r.inspect_error.trim());
  }
  return {
    oom_killed: observedOom(receipts),
    container_mem_limit_mb: memLimit,
    container_mem_reservation_mb: memRes,
    container_cpus: cpus,
    containers_inspected: inspected,
    inspect_error: errors.length ? errors.join('; ') : (inspected === 0 ? 'no containers inspected' : null),
  };
}

/** Determine container OOMKilled strictly from host-side Docker inspection receipts (never untrusted exception text). */
export function detectWeekOomKilled(
  containerInfra: { oom_killed?: unknown } | null | undefined,
  _exc?: string | null | undefined,
): boolean {
  return containerInfra?.oom_killed === true;
}

export function isGrade(g: unknown): g is WeekGrade {
  const x = g as WeekGrade;
  const conventionsOk =
    x?.conventions === undefined ||
    (typeof x.conventions === 'object' &&
      x.conventions !== null &&
      !Array.isArray(x.conventions) &&
      Object.values(x.conventions).every(
        (c) =>
          c !== null &&
          typeof c === 'object' &&
          !Array.isArray(c) &&
          (c.pass === null || typeof c.pass === 'boolean') &&
          Array.isArray(c.rules),
      ));
  return !!x && typeof x.ticket_id === 'string' && typeof x.f2p?.passed === 'boolean' && Array.isArray(x.f2p?.failing) && Array.isArray(x.p2p?.new_failures)
    && Array.isArray(x.p2p?.deleted) && typeof x.solved === 'boolean' && Array.isArray(x.diff_files) && conventionsOk;
}

/** scored with a valid grade for this ticket; a harness error when the harness could not restart for it (HE-WEEK-011);
 *  a safety stop when a provider's safety filter stopped the attempt (R95; counted as scored and not solved, never rerun);
 *  a lease stop (HE-WEEK-009) when the metering proxy refused a request because the week-run's lease could not hold its
 *  reservation, which no rerun can fix; otherwise a model error when the slot saw upstream failures, else infra. */
export function classify(grade: unknown, ticketId: string, exception: string | null, upstreamFailures: number, leaseRefusals = 0, safetyStops = 0, oomKilled = false): { status: 'scored' | 'infra_error' | 'model_error' | 'harness_error' | 'safety_stop'; stop_code: string | null } {
  if (safetyStops > 0) return { status: 'safety_stop', stop_code: null };
  if (leaseRefusals > 0) return { status: 'infra_error', stop_code: 'HE-WEEK-009' };
  // Reserve HE-WEEK-014 exclusively for host-inspected OOM receipts (ignore HE-WEEK-014 appearing in exception text).
  const rawCoded = /HE-(?:WEEK|SANDBOX)-0\d\d/.exec(exception ?? '')?.[0] ?? null;
  const coded = rawCoded === 'HE-WEEK-014' ? null : rawCoded;
  // QM harness-restart failures (HE-WEEK-011) stay harness_error ahead of OOM.
  if (coded === 'HE-WEEK-011') return { status: 'harness_error', stop_code: coded };
  // Host-inspected container OOMKilled classifies symmetrically as HE-WEEK-014 infra_error (suite commands end in "; true", so verifier OOM can otherwise emit exit 0).
  if (oomKilled) return { status: 'infra_error', stop_code: 'HE-WEEK-014' };
  const timeout = exception?.startsWith('AgentTimeoutError') ?? false;
  if (isGrade(grade) && grade.ticket_id === ticketId && (!exception || timeout)) return { status: 'scored', stop_code: null };
  if (upstreamFailures > 0 && !coded) return { status: 'model_error', stop_code: 'HE-WEEK-007' };
  return { status: 'infra_error', stop_code: coded ?? 'HE-WEEK-007' };
}

// --------------------------------------------------------------------------------------------------------------- run

interface Args { prereg: string; shard: string; root: string; fake: boolean; uncounted: string | null; resume: boolean; inject: string | null;
  gstackBundle: string | null; allowUnpinnedGstack: boolean; gbrainBundle: string | null; allowUnpinnedGbrain: boolean; backupDir: string | null; portBase: number; venv: string; cache: string | null;
  phase: 'look' | 'rest' | null; go: string | null; halt: string | null }

interface Ctx { a: Args; plan: WeekPlan; pin: typeof PIN; dir: string; log: string; commit: string; machine: string; gw: string; images: Record<string, { window: string; harness: string; recipeSha: string; qm?: string }>;
  tarballs: { gstack?: { path: string; sha256: string; commit?: string }; gbrain?: { path: string; sha256: string; binary_sha256?: string } }; fakeUrl: string | null; canary: string | null }

function say(c: { log: string }, m: string) {
  const line = now() + ' ' + m;
  console.log(line);
  appendFileSync(c.log, line + '\n');
}

function docker(c: Ctx, args: string[], timeoutMs = 600_000) {
  return sh(['docker', ...args], { log: c.log, timeoutMs });
}

function helper(c: Ctx, image: string, mounts: string[][], script: string, timeoutMs = 600_000) {
  const v = mounts.flatMap(([src, dst, mode]) => ['-v', src + ':' + dst + (mode ? ':' + mode : '')]);
  return docker(c, ['run', '--rm', '--network', 'none', '--user', '0', ...v, image, 'bash', '-c', script], timeoutMs);
}

export function weekHarnessDockerfile(windowImage: string, harnesses: { 'claude-code': string; codex: string; 'gemini-cli'?: string }): string {
  const pkgs = ['@anthropic-ai/claude-code@' + harnesses['claude-code'], '@openai/codex@' + harnesses.codex,
    ...(harnesses['gemini-cli'] ? ['@google/gemini-cli@' + harnesses['gemini-cli']] : [])];
  return 'FROM ' + windowImage + '\nENV TZ=UTC\nENV NODE_OPTIONS=--dns-result-order=ipv4first\nRUN npm install -g --no-audit --no-fund ' + pkgs.join(' ') + ' && npm cache clean --force\n'
    + 'RUN command -v jq >/dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends jq && rm -rf /var/lib/apt/lists/*; }\n';
}

export function weekQmDockerfile(windowImage: string, nodeImage: string): string {
  return 'FROM ' + windowImage + '\nENV TZ=UTC\nENV NODE_OPTIONS=--dns-result-order=ipv4first\nCOPY --from=' + nodeImage + ' /usr/local/bin/node /opt/he-qm-node/bin/node\n';
}

/** Enables git-history and UTC-clock sandbox hygiene for WeekDockerEnvironment; leaves egress skipped because
 *  WeekDockerEnvironment still runs Harbor's gost host-blocklist sidecar (egress.py:217-219; deny-by-default network
 *  isolation is tracked separately so sandbox-hygiene.json records egress=skipped honestly). */
export function weekSandboxHygiene(repo: string, cutoffCommit: string) {
  return { repo, cutoff_commit: cutoffCommit, skip_clock: false, check_egress: false } as const;
}

/** Read a window Dockerfile once as raw bytes, verify optional preregistered recipe_sha256 and immutable @sha256 base
 *  pinning against that exact buffer, and return the bytes + sha256 so tagging and docker build -f - consume the same content. */
export function prepareWindowBuildRecipe(recipePath: string, expectedSha256?: string): { bytes: Uint8Array; sha256: string } {
  const bytes = new Uint8Array(readFileSync(recipePath));
  const digest = sha256(bytes);
  if (expectedSha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(expectedSha256))) throw new Error('HE-WEEK-005 preregistered recipe_sha256 for ' + recipePath + ' is not 64 lowercase hex characters');
  if (expectedSha256 && digest !== expectedSha256) {
    throw new Error('HE-WEEK-005 Dockerfile ' + recipePath + ' has sha256 ' + digest + ', not the preregistered ' + expectedSha256);
  }
  const violations = findUnpinnedDockerfileRefs(new TextDecoder().decode(bytes), { allowLocalImages: false });
  if (violations.length) {
    const detail = violations.map((v) => 'L' + v.line + ' ' + v.directive + ' ' + v.ref).join(', ');
    throw new Error('HE-WEEK-005 unpinned base image(s) in ' + recipePath + ': ' + detail + '; pin by immutable @sha256:<64 hex> digest (scripts/week-eng/build-tasks.py pin-dockerfiles)');
  }
  return { bytes, sha256: digest };
}

function buildImages(c: Ctx, win: WeekWindow) {
  const recipe = join(win.dir, win.image.recipe);
  const expectedRecipeSha = c.plan.prereg.windows.find((w) => w.id === win.window)?.recipe_sha256;
  let prepared: { bytes: Uint8Array; sha256: string };
  try {
    prepared = prepareWindowBuildRecipe(recipe, expectedRecipeSha);
  } catch (e) {
    stop('HE-WEEK-005', (e as Error)?.message ?? String(e));
  }
  const tag = win.sha256.slice(0, 12) + '-' + prepared!.sha256.slice(0, 8);
  const window = 'week-window-' + win.window.toLowerCase() + ':' + tag;
  if (docker(c, ['image', 'inspect', window]).code !== 0) {
    say(c, 'building the window image ' + window);
    const r = sh(['docker', 'build', '-q', '-t', window, '-f', '-', resolve(recipe, '..')], { input: prepared!.bytes, log: c.log, timeoutMs: 3_600_000 });
    if (r.code !== 0) stop('HE-WEEK-005', 'the window image ' + window + ' did not build (run.log)');
  }
  const h = c.pin.harnesses;
  const gmTag = h['gemini-cli'] ? '-gm' + h['gemini-cli'] : '';
  const harness = 'week-harness-' + win.window.toLowerCase() + ':' + tag + '-cc' + h['claude-code'] + '-cx' + h.codex + gmTag + '-jq-utc-ipv4';
  if (docker(c, ['image', 'inspect', harness]).code !== 0) {
    say(c, 'building the harness layer ' + harness);
    const df = weekHarnessDockerfile(window, h);
    const r = sh(['docker', 'build', '-q', '-t', harness, '-'], { input: df, log: c.log, timeoutMs: 1_800_000 });
    if (r.code !== 0) stop('HE-WEEK-005', 'the harness layer ' + harness + ' did not build (run.log)');
  }
  const bins = ['node', 'npm', 'git', 'bash', 'jq', 'claude', 'codex', ...(h['gemini-cli'] ? ['gemini'] : [])].join(' ');
  const probe = docker(c, ['run', '--rm', '--network', 'none', harness, 'bash', '-c', 'for b in ' + bins + '; do command -v $b >/dev/null || echo missing-$b; done']);
  if (probe.out.includes('missing-')) stop('HE-WEEK-005', 'the harness image ' + harness + ' lacks ' + probe.out.trim().replaceAll('\n', ', ') + ' (the window image needs node, npm, git and bash; the harness layer adds jq, which the gbrain helpers of gstack need)');
  c.images[win.window] = { window, harness, recipeSha: prepared!.sha256 };
}

/** Sanitize pin.qm.node_image into a safe Docker tag fragment (uses 12-char digest prefix when pinned by @sha256:). */
export function qmNodeImageTag(node: string): string {
  return node.includes('@sha256:')
    ? node.slice(node.indexOf('@sha256:') + 8, node.indexOf('@sha256:') + 20)
    : (node.split(':')[1] ?? node).replace(/[^a-zA-Z0-9_.-]/g, '-');
}

/** Validate that a QM node_image is pinned by immutable @sha256:<64 hex> digest (for new Wave 4+ pin files). */
const QM_NODE_IMAGE_PINNED_RE = /^(?!harness-eval\/)[A-Za-z0-9][A-Za-z0-9._\/:-]*@sha256:[0-9a-f]{64}$/;
export const isPinnedQmNodeImage = (node: unknown): boolean => typeof node === 'string' && QM_NODE_IMAGE_PINNED_RE.test(node);
export function assertPinnedQmNodeImage(node: string): void {
  if (!isPinnedQmNodeImage(node)) {
    throw new Error('HE-WEEK-005 unpinned QM node_image ' + node + '; pin pin.qm.node_image by immutable @sha256:<64 hex> digest');
  }
}

/** Frozen historical Wave 1–3 pin files exempted from hard QM node_image @sha256 enforcement.
 *  Hardcoded independently of WEEK_PINS so adding any Wave 4+ pin to WEEK_PINS enforces @sha256 pinning automatically. */
export const LEGACY_UNPINNED_QM_PINS: ReadonlySet<string> = new Set<string>([WEEK_PIN, WEEK_PIN_W3]);

/** Enforce @sha256 digest pinning on pin.qm.node_image for all new week pin files, with an explicit warning-only
 *  exemption solely for the two hardcoded frozen historical Wave 1–3 pin files so reproducing prior runs still works. */
export function checkQmNodeImagePin(node: string, pinPath: string): { enforced: boolean; warning?: string } {
  const norm = pinPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const isLegacy = [...LEGACY_UNPINNED_QM_PINS].some((p) => norm === p || norm.endsWith('/' + p));
  if (isLegacy) {
    if (!isPinnedQmNodeImage(node)) {
      return {
        enforced: false,
        warning: 'warning: frozen historical pin ' + pinPath + ' uses unpinned pin.qm.node_image ' + node + '; new pins must pin by @sha256 digest',
      };
    }
    return { enforced: true };
  }
  assertPinnedQmNodeImage(node);
  return { enforced: true };
}

/** A shard with a QM cell: the QM task image (the window image plus the Node binary of the pin's node_image at
 *  /opt/he-qm-node/bin/node); QM's source stage and a base core built from harnesses/qm/Dockerfile at the week pin's QM
 *  commit, as vm-run.sh builds them; core itself, that base plus the files QM main's own Dockerfile copies and the base
 *  lacks (qm-week.Dockerfile); and the pinned Postgres image. agents.py checks core's harness-eval.commit label and the
 *  daemon's sha256 in the source stage. */
function buildQm(c: Ctx, win: WeekWindow) {
  const node = c.pin.qm.node_image as string;
  try {
    const chk = checkQmNodeImagePin(node, c.plan.prereg.pin);
    if (chk.warning) say(c, chk.warning);
  } catch (e) {
    stop('HE-WEEK-005', (e as Error)?.message ?? String(e));
  }
  const nodeTag = qmNodeImageTag(node);
  const recipeSha = c.images[win.window]!.recipeSha.slice(0, 8);
  const image = 'week-qm-' + win.window.toLowerCase() + ':' + win.sha256.slice(0, 12) + '-' + recipeSha + '-node' + nodeTag + '-utc-ipv4';
  if (docker(c, ['image', 'inspect', image]).code !== 0) {
    say(c, 'building the QM task image ' + image);
    const df = weekQmDockerfile(c.images[win.window]!.window, node);
    if (sh(['docker', 'build', '-q', '-t', image, '-'], { input: df, log: c.log, timeoutMs: 1_800_000 }).code !== 0) stop('HE-WEEK-005', 'the QM task image ' + image + ' did not build (run.log)');
  }
  const v = docker(c, ['run', '--rm', '--network', 'none', image, '/opt/he-qm-node/bin/node', '-v']).out.trim();
  if (!v.startsWith('v24.')) stop('HE-WEEK-005', 'the QM task image ' + image + ' has no Node 24 at /opt/he-qm-node/bin/node (' + v.slice(-200) + ')');
  c.images[win.window]!.qm = image;
  const commit = c.pin.qm.commit as string;
  const label = (ref: string) => docker(c, ['image', 'inspect', '-f', '{{index .Config.Labels "harness-eval.commit"}}', ref]).out.trim();
  const [src, base, core] = ['qm-src', 'qm-base', 'qm'].map((n) => 'harness-eval/' + n + ':' + commit.slice(0, 12)) as [string, string, string];
  const extra = (ref: string) => docker(c, ['image', 'inspect', '-f', '{{index .Config.Labels "harness-eval.week-core-extra"}}', ref]).out.trim();
  if (label(core) !== commit || !extra(core)) {
    for (const [tag, target] of [[src, ['--target', 'src']], [base, []]] as const) {
      if (docker(c, ['image', 'inspect', tag]).code === 0) continue;
      say(c, 'building ' + tag + ' at QM ' + commit + ' (harnesses/qm/Dockerfile)');
      if (docker(c, ['build', '-q', '--build-arg', 'QM_COMMIT=' + commit, '--build-arg', 'QM_VERSION=main@' + commit.slice(0, 8), ...target, '-t', tag, '-f', join(REPO, 'harnesses/qm/Dockerfile'), join(REPO, 'harnesses/qm')], 3_600_000).code !== 0)
        stop('HE-WEEK-005', tag + ' did not build at QM ' + commit + ' (run.log)');
    }
    say(c, 'building ' + core + ': ' + base + ' plus the core files QM main copies (qm-week.Dockerfile)');
    if (docker(c, ['build', '-q', '--build-arg', 'QM_SRC=' + src, '--build-arg', 'QM_BASE=' + base, '-t', core, '-f', join(HERE, 'qm-week.Dockerfile'), HERE], 1_800_000).code !== 0
      || label(core) !== commit || !extra(core)) stop('HE-WEEK-005', core + ' did not build at QM ' + commit + ' (run.log)');
  }
  const pg = JSON.parse(readFileSync(join(HERE, 'pin.json'), 'utf8')).harnesses.qm.postgres_image as string;
  if (docker(c, ['image', 'inspect', pg]).code !== 0 && docker(c, ['pull', '-q', pg], 1_800_000).code !== 0) stop('HE-WEEK-005', 'could not pull ' + pg);
  say(c, 'qm: QM ' + commit + ' (committed ' + c.pin.qm.commit_date + '), task image ' + image + ' (' + v + '), ' + pg);
}

export function resolveGstackBundle(
  check: { commit: string; content_sha256: string; tarball_sha256: string },
  pin: { commit: string; content: { sha256: string } },
  opts: { path: string; allowUnpinned: boolean; uncounted: string | null; prior?: { commit: string; content_sha256: string } | null },
): { path: string; sha256: string; commit?: string } {
  const pinMatches = check.content_sha256 === pin.content.sha256 && check.commit === pin.commit;
  if (!pinMatches && !(opts.allowUnpinned && opts.uncounted)) {
    stop('HE-WEEK-004', 'the gstack bundle ' + opts.path + ' is commit ' + check.commit + ' with content digest ' + check.content_sha256 + ', not the week pin\'s ' + pin.commit + ' ' + pin.content.sha256);
  }
  if (opts.prior && (opts.prior.commit !== check.commit || opts.prior.content_sha256 !== check.content_sha256)) {
    stop('HE-WEEK-002', 'this shard already accepted gstack bundle commit ' + opts.prior.commit + ' (' + opts.prior.content_sha256 + '); refusing to resume with ' + check.commit + ' (' + check.content_sha256 + ')');
  }
  return { path: opts.path, sha256: check.tarball_sha256, ...(pinMatches ? {} : { commit: check.commit }) };
}

export function inspectGbrainBundle(path: string): { tarball_sha256: string; binary_sha256: string; binary_bytes: number } {
  const py = [
    'import hashlib, json, posixpath, sys, tarfile',
    'p = sys.argv[1]',
    'th = hashlib.sha256()',
    'with open(p, "rb") as f:',
    '  for chunk in iter(lambda: f.read(1 << 20), b""): th.update(chunk)',
    'found = None',
    'with tarfile.open(p, "r:gz") as tf:',
    '  for m in tf.getmembers():',
    '    norm = posixpath.normpath(m.name)',
    '    if m.name.startswith("/") or norm.startswith("..") or norm == "..": raise SystemExit("unsafe tar entry: " + m.name)',
    '    if norm == "gbrain/bin/gbrain":',
    '      if found is not None: raise SystemExit("duplicate gbrain/bin/gbrain entry")',
    '      if not m.isfile(): raise SystemExit("gbrain/bin/gbrain is not a regular file")',
    '      bh = hashlib.sha256(); n = 0; src = tf.extractfile(m)',
    '      assert src is not None',
    '      for chunk in iter(lambda: src.read(1 << 20), b""): bh.update(chunk); n += len(chunk)',
    '      found = (bh.hexdigest(), n)',
    'if found is None: raise SystemExit("missing gbrain/bin/gbrain in bundle")',
    'print(json.dumps({"tarball_sha256": th.hexdigest(), "binary_sha256": found[0], "binary_bytes": found[1]}))',
  ].join('\n');
  const r = sh(['python3', '-c', py, path], { timeoutMs: 300_000 });
  if (r.code !== 0) stop('HE-WEEK-004', 'the gbrain bundle check failed: ' + r.out.trim().slice(-400));
  return JSON.parse(r.out.trim().split('\n').pop()!);
}

export function resolveGbrainBundle(
  check: { tarball_sha256: string; binary_sha256: string },
  pin: { binary_sha256: string; tarball: { sha256: string } },
  opts: { path: string; allowUnpinned: boolean; uncounted: string | null; prior?: { tarball_sha256: string; binary_sha256: string } | null },
): { path: string; sha256: string; binary_sha256?: string } {
  const pinMatches = check.tarball_sha256 === pin.tarball.sha256 && check.binary_sha256 === pin.binary_sha256;
  if (!pinMatches && !(opts.allowUnpinned && opts.uncounted)) {
    stop('HE-WEEK-004', 'the gbrain bundle ' + opts.path + ' is ' + check.tarball_sha256 + ' (binary ' + check.binary_sha256 + '), not the week pin\'s ' + pin.tarball.sha256 + ' (' + pin.binary_sha256 + ')');
  }
  if (opts.prior && (opts.prior.tarball_sha256 !== check.tarball_sha256 || opts.prior.binary_sha256 !== check.binary_sha256)) {
    stop('HE-WEEK-002', 'this shard already accepted gbrain bundle ' + opts.prior.tarball_sha256 + ' (binary ' + opts.prior.binary_sha256 + '); refusing to resume with ' + check.tarball_sha256 + ' (' + check.binary_sha256 + ')');
  }
  return { path: opts.path, sha256: check.tarball_sha256, ...(pinMatches ? {} : { binary_sha256: check.binary_sha256 }) };
}

function checkBundles(c: Ctx) {
  const arms = new Set(shardWeekRuns(c.plan, c.a.shard).map((r) => r.cell.arm));
  const wantG = [...arms].some((a) => GSTACK_ARMS.includes(a));
  const wantB = [...arms].some((a) => GBRAIN_ARMS.includes(a));
  if (wantG !== !!c.a.gstackBundle) stop('HE-WEEK-001', wantG ? 'this shard has gstack arms: give --gstack-bundle' : 'this shard has no gstack arm: drop --gstack-bundle');
  if (wantB !== !!c.a.gbrainBundle) stop('HE-WEEK-001', wantB ? 'this shard has gbrain arms: give --gbrain-bundle' : 'this shard has no gbrain arm: drop --gbrain-bundle');
  if (c.a.gstackBundle) {
    const path = resolve(c.a.gstackBundle);
    const py = 'import json,sys; sys.path.insert(0, sys.argv[1]); import delivery as d; r = d.verify_bundle(sys.argv[2]); print(json.dumps(r))';
    const r = sh(['python3', '-c', py, HERE, path], { timeoutMs: 1_800_000 });
    if (r.code !== 0) stop('HE-WEEK-004', 'the gstack bundle check failed: ' + r.out.trim().slice(-400));
    const check = JSON.parse(r.out.trim().split('\n').pop()!);
    const checkPath = join(c.dir, 'gstack-bundle-check.json');
    let prior: { commit: string; content_sha256: string } | null = null;
    if (existsSync(checkPath)) {
      try {
        const parsed = JSON.parse(readFileSync(checkPath, 'utf8'));
        if (typeof parsed?.commit !== 'string' || typeof parsed?.content_sha256 !== 'string') {
          stop('HE-WEEK-002', 'existing gstack-bundle-check.json is missing commit or content_sha256');
        }
        prior = { commit: parsed.commit, content_sha256: parsed.content_sha256 };
      } catch (e) {
        if (e instanceof WeekStop) throw e;
        stop('HE-WEEK-002', 'could not read existing gstack-bundle-check.json: ' + ((e as Error)?.message ?? String(e)));
      }
    }
    c.tarballs.gstack = resolveGstackBundle(check, c.pin.bundle, { path, allowUnpinned: c.a.allowUnpinnedGstack, uncounted: c.a.uncounted, prior });
    writeFileSync(checkPath, JSON.stringify(check, null, 2) + '\n');
  }
  if (c.a.gbrainBundle) {
    const path = resolve(c.a.gbrainBundle);
    const check = inspectGbrainBundle(path);
    const checkPath = join(c.dir, 'gbrain-bundle-check.json');
    let prior: { tarball_sha256: string; binary_sha256: string } | null = null;
    if (existsSync(checkPath)) {
      try {
        const parsed = JSON.parse(readFileSync(checkPath, 'utf8'));
        if (typeof parsed?.tarball_sha256 !== 'string' || typeof parsed?.binary_sha256 !== 'string') {
          stop('HE-WEEK-002', 'existing gbrain-bundle-check.json is missing tarball_sha256 or binary_sha256');
        }
        prior = { tarball_sha256: parsed.tarball_sha256, binary_sha256: parsed.binary_sha256 };
      } catch (e) {
        if (e instanceof WeekStop) throw e;
        stop('HE-WEEK-002', 'could not read existing gbrain-bundle-check.json: ' + ((e as Error)?.message ?? String(e)));
      }
    }
    c.tarballs.gbrain = resolveGbrainBundle(check, c.pin.gbrain, { path, allowUnpinned: c.a.allowUnpinnedGbrain, uncounted: c.a.uncounted, prior });
    writeFileSync(checkPath, JSON.stringify(check, null, 2) + '\n');
  }
}

function providerKeyNames(): string[] {
  const text = readFileSync(join(REPO, 'scripts/ubicloud/provider-keys.sh'), 'utf8');
  return (/^provider_keys=\(([^)]*)\)/m.exec(text)?.[1] ?? '').split(/\s+/).filter(Boolean);
}

function startFake(c: Ctx) {
  c.canary = 'fake-provider-key-canary-' + randomBytes(16).toString('hex');
  writeFileSync(join(c.dir, 'canary.txt'), c.canary);
  const port = c.a.portBase + 9;
  spawn(['bun', join(HERE, 'fake-upstream.ts'), '--listen', '127.0.0.1:' + port, '--log', join(c.dir, 'fake-upstream.jsonl'), '--bodies', join(c.dir, 'fake-upstream-bodies.jsonl'),
    '--canary-env', 'FAKE_UPSTREAM_CANARY', '--tool-call', '--fake-run'], { cwd: REPO, env: { ...safeEnv(), FAKE_UPSTREAM_CANARY: c.canary }, log: join(c.dir, 'fake-upstream.log') });
  c.fakeUrl = 'http://127.0.0.1:' + port;
}

export function proxyLaunchArgs(o: { listen: string; ledger: string; leaseUsd: number; runId: string; fresh: boolean; usageLog: string; models: string; captureDir: string; maxOut: number; upstream: string[]; reservationWaitMs?: number }): string[] {
  const waitMs = o.reservationWaitMs ?? DEFAULT_RESERVATION_WAIT_MS;
  return ['bun', 'runner/proxy/metering-proxy.ts', '--listen', o.listen, '--budget-ledger', o.ledger, '--lease-usd', String(o.leaseUsd),
    '--run-id', o.runId, ...(o.fresh ? ['--new-run'] : []), '--usage-log', o.usageLog, '--allow-models', o.models, '--refuse-hosted-tools',
    '--capture-bodies', o.captureDir, '--max-output-tokens', String(o.maxOut), '--reservation-wait-ms', String(waitMs), ...o.upstream];
}

export function weekMounts(o: { work: string; home: string; instructionFile?: string | null }): Array<{ type: 'bind'; source: string; target: string; read_only?: boolean }> {
  return [
    { type: 'bind', source: o.work, target: '/work' },
    { type: 'bind', source: o.home, target: '/root' },
    ...(o.instructionFile ? [{ type: 'bind' as const, source: o.instructionFile, target: WEEK_INSTRUCTION_PATH, read_only: true }] : []),
  ];
}

/** Build the per-ticket week kwarg passed to Harbor's frontier agent classes, wiring offline=true and the ticket's
 *  bounded agent timeout_sec so agents.py/week_arms.py export GSTACK_OFFLINE=1 and GSTACK_DEADLINE_EPOCH at launch. */
export function weekAgentKwarg(o: {
  harness: WeekRun['cell']['harness'];
  arm: WeekArm;
  ticket: number;
  repo: string;
  origin: string;
  weekStart: string;
  agentTimeoutSec: number;
  injectFailure?: boolean;
  qm?: { state: string; thread: string; memoryWaitSec?: number; resourceLimits?: { memory_reservation_mb: number; memory_limit_mb: number; cpus: number } };
  gstackTarball?: { path: string; sha256: string; commit?: string };
  gbrainTarball?: { path: string; sha256: string; binary_sha256?: string };
  pinFile?: string;
}) {
  if (!Number.isInteger(o.agentTimeoutSec) || o.agentTimeoutSec < 0) stop('HE-WEEK-001', 'agent_timeout_sec must be a non-negative integer, not ' + o.agentTimeoutSec);
  const isQm = o.harness === 'qm';
  const pinFile = o.pinFile ? basename(o.pinFile) : undefined;
  return {
    arm: o.arm,
    ticket: o.ticket,
    repo: o.repo,
    origin: o.origin,
    week_start: o.weekStart,
    offline: true,
    ...(pinFile && pinFile !== basename(WEEK_PIN) ? { pin_file: pinFile } : {}),
    ...(o.injectFailure ? { inject_failure: true } : {}),
    ...(!isQm ? { instruction_path: WEEK_INSTRUCTION_PATH, ...(o.agentTimeoutSec > 0 ? { timeout_sec: o.agentTimeoutSec } : {}) } : {}),
    ...(isQm && o.qm ? { qm: { state: o.qm.state, thread: o.qm.thread, turn_timeout_sec: o.agentTimeoutSec, memory_wait_sec: o.qm.memoryWaitSec ?? QM_MEMORY_WAIT_SEC, ...(o.qm.resourceLimits ? { resource_limits: o.qm.resourceLimits } : {}) } } : {}),
    ...(GSTACK_ARMS.includes(o.arm) && o.gstackTarball ? { gstack_tarball: o.gstackTarball } : {}),
    ...(GBRAIN_ARMS.includes(o.arm) && o.gbrainTarball ? { gbrain_tarball: o.gbrainTarball } : {}),
  };
}

interface Services { proxy: ReturnType<typeof Bun.spawn>; broker: ReturnType<typeof Bun.spawn>; token: string; proxyUrl: string; brokerUrl: string; usage: string; ledger: string; leaseRun: string; maxOut: number }

export function resolveLeaseMaxOutputTokens(o: { ledger: string; leaseRun: string; fresh: boolean; cellModel: string; pinModels?: Record<string, { max_output_tokens: number }> }): number {
  if (!o.fresh && existsSync(o.ledger)) {
    try {
      const recorded = BudgetRun.leaseMaxOutputTokens(o.ledger, o.leaseRun);
      if (typeof recorded === 'number' && Number.isFinite(recorded) && recorded > 0) return recorded;
    } catch { /* proxy openLease surfaces unreadable ledgers via HE-WEEK-009 */ }
  }
  const pinModels = o.pinModels ?? (JSON.parse(readFileSync(join(HERE, 'pin.json'), 'utf8')).models as Record<string, { max_output_tokens: number }>);
  const cellMax = pinModels[o.cellModel]?.max_output_tokens;
  return typeof cellMax === 'number' && cellMax > 0 ? cellMax : Math.max(...Object.values(pinModels).map((x) => x.max_output_tokens));
}

async function startServices(c: Ctx, wr: WeekRun, records: string, fresh: boolean): Promise<Services> {
  const py = 'import json,sys; sys.path.insert(0, sys.argv[1]); import frontier_settings as f, week_arms as w; print(",".join(sorted(set(f.slot_models(sys.argv[2], sys.argv[3])) | set(w.slot_extra_models(sys.argv[4])))))';
  const m = sh(['python3', '-c', py, HERE, wr.cell.harness, wr.cell.model, wr.cell.arm]);
  if (m.code !== 0) stop('HE-WEEK-009', 'could not read the slot models: ' + m.out.trim().slice(-300));
  const models = m.out.trim();
  const token = randomBytes(32).toString('hex');
  const leaseRun = c.plan.prereg.run_id + ':' + wr.cell.id + ':' + wr.window + ':r' + wr.run;
  const usage = join(records, 'proxy-usage.ndjson');
  const ledger = join(c.dir, 'ledger.sqlite');
  const maxOut = resolveLeaseMaxOutputTokens({ ledger, leaseRun, fresh, cellModel: wr.cell.model });
  const keys: Record<string, string> = {};
  for (const k of providerKeyNames()) {
    if (c.fakeUrl) keys[k] = c.canary!;
    else if (process.env[k]) keys[k] = process.env[k]!;
  }
  const upstream = c.fakeUrl ? ['anthropic', 'openai', 'particle', 'openrouter', 'google', 'xai'].flatMap((p) => ['--upstream', p + '=' + c.fakeUrl + (p === 'anthropic' || p === 'openai' ? '' : '/' + p)]) : [];
  const port = c.a.portBase;
  const proxy = spawn(proxyLaunchArgs({ listen: c.gw + ':' + port, ledger, leaseUsd: leaseOf(c.plan.prereg, wr.cell), runId: leaseRun, fresh, usageLog: usage, models, captureDir: join(records, 'jobs'), maxOut, upstream }),
    { cwd: REPO, env: { ...safeEnv(), ...keys, SHOOTOUT_PROXY_CONTROL_TOKEN: token }, log: join(records, 'proxy.log') });
  const proxyUrl = 'http://' + c.gw + ':' + port;
  const brokerUrl = 'http://127.0.0.1:' + (port + 1);
  const broker = spawn(['bun', join(HERE, 'broker.ts'), '--listen', '127.0.0.1:' + (port + 1), '--proxy', proxyUrl, '--gateway', proxyUrl, '--models', models, '--log', join(records, 'binds.jsonl'), '--capture'],
    { cwd: REPO, env: { ...safeEnv(), SHOOTOUT_PROXY_CONTROL_TOKEN: token }, log: join(records, 'broker.log') });
  for (let i = 0; i < 120; i++) {
    try {
      const s = await (await fetch(proxyUrl + '/__proxy/status')).json() as { run_id?: string };
      if (s.run_id === leaseRun && (await fetch(brokerUrl + '/binds')).ok) return { proxy, broker, token, proxyUrl, brokerUrl, usage, ledger, leaseRun, maxOut };
    } catch { /* not up yet */ }
    await Bun.sleep(500);
  }
  proxy.kill(); broker.kill();
  return stop('HE-WEEK-009', 'the metering proxy (lease ' + leaseRun + ') or the broker did not come up; see ' + records + '/proxy.log and broker.log');
}

/** One key's meter as POST /__proxy/finalize returned it. finalized is false when the call itself failed, so no meter was
 *  read (usd and requests are then 0 and say nothing). undrained counts requests still in flight after the drain wait:
 *  their cost is in the ledger (an open reservation) and not in this meter. */
export interface FinalizedMeter { finalized: boolean; usd: number; requests: number; unpriced: number; undrained: number; meteringErrors: number; lastMeteringError?: string;
  /** Provider safety stops the proxy's meter holds for the key, kept apart from the usage log (a line that could not be written loses none). */
  safetyStops?: string[] }

/** Max ms to wait for open proxy reservations to settle after a timed-out/failed attempt before starting retry attempt 2. */
export const DEFAULT_RETRY_SETTLE_WAIT_MS = 90_000;

export interface ProxySettlementWait extends SettlementWaitResult {
  ok: boolean;
  error?: string;
}

/** Wait briefly for any open in-flight requests on the week-run proxy lease to finish settling before retrying a timed-out
 *  ticket or evaluating a between-ticket spend ceiling. Returns in <1 ms when nothing is in flight; never drops open holds. */
/** Unbind the finished trial's slot before draining settlement so a container still winding down after a Harbor
 *  timeout cannot open new paid requests after trials.jsonl is written; already-accepted in-flight requests still settle. */
export async function unbindTrialSlots(
  s: { brokerUrl?: string; proxyUrl: string; token: string },
  slot?: string | null,
): Promise<{ ok: boolean; error: string | null }> {
  const errors: string[] = [];
  let ok = false;
  const post = async (label: string, url: string, init: RequestInit) => {
    try {
      const res = await fetch(url, { method: 'POST', ...init, signal: AbortSignal.timeout(10_000) });
      if (res.ok) return true;
      errors.push(label + ' returned HTTP ' + res.status);
    } catch (e) { errors.push(label + ' failed: ' + ((e as Error)?.message ?? String(e)).slice(0, 120)); }
    return false;
  };
  const brokerOk = s.brokerUrl ? await post('broker unbind-all', s.brokerUrl + '/unbind-all', {}) : false;
  if (slot) ok = await post('proxy unbind ' + slot, s.proxyUrl + '/__proxy/unbind', { headers: { 'content-type': 'application/json', 'x-proxy-control': s.token }, body: JSON.stringify({ slot }) });
  else ok = brokerOk;
  return { ok, error: ok ? null : errors.join('; ') || 'no unbind route was available' };
}

export async function waitForProxySettlement(
  s: { proxyUrl: string; token: string },
  opts: { key?: string; timeoutMs?: number } = {},
): Promise<ProxySettlementWait> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RETRY_SETTLE_WAIT_MS;
  const failWait = (error: string): ProxySettlementWait => ({
    ok: false, settled: false, inflight: -1, open_entries: null, waited_ms: 0,
    inflight_reserved_usd: null, committed_usd: null, settled_usd: null, lease_usd: null, error,
  });
  try {
    const res = await fetch(s.proxyUrl + '/__proxy/wait-settled', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-proxy-control': s.token },
      body: JSON.stringify({ timeout_ms: timeoutMs, ...(opts.key ? { key: opts.key } : {}) }),
      signal: AbortSignal.timeout(timeoutMs + 30_000),
    });
    if (!res.ok) return failWait('wait-settled returned HTTP ' + res.status);
    const body = await res.json() as Partial<SettlementWaitResult>;
    return {
      ok: true,
      settled: body.settled === true,
      inflight: typeof body.inflight === 'number' && Number.isFinite(body.inflight) ? body.inflight : 0,
      open_entries: typeof body.open_entries === 'number' && Number.isFinite(body.open_entries) ? body.open_entries : null,
      waited_ms: typeof body.waited_ms === 'number' && Number.isFinite(body.waited_ms) ? body.waited_ms : 0,
      inflight_reserved_usd: typeof body.inflight_reserved_usd === 'number' ? body.inflight_reserved_usd : null,
      committed_usd: typeof body.committed_usd === 'number' ? body.committed_usd : null,
      settled_usd: typeof body.settled_usd === 'number' ? body.settled_usd : null,
      lease_usd: typeof body.lease_usd === 'number' ? body.lease_usd : null,
    };
  } catch (e) {
    return failWait('wait-settled request failed: ' + ((e as Error)?.message ?? String(e)).slice(0, 200));
  }
}

export async function finalizeKey(s: { proxyUrl: string; token: string }, key: string, timeoutMs = 30_000): Promise<FinalizedMeter> {
  const none = { finalized: false, usd: 0, requests: 0, unpriced: 0, undrained: 0, meteringErrors: 0 };
  try {
    const res = await fetch(s.proxyUrl + '/__proxy/finalize', { method: 'POST', headers: { 'content-type': 'application/json', 'x-proxy-control': s.token }, body: JSON.stringify({ key, timeout_ms: timeoutMs }), signal: AbortSignal.timeout(timeoutMs + 30_000) });
    if (!res.ok) return { ...none, lastMeteringError: 'finalize returned HTTP ' + res.status };
    const body = await res.json() as { usd?: unknown; requests?: unknown; unpriced?: unknown; metering_errors?: unknown; last_metering_error?: unknown; undrained?: unknown; safety_stops?: unknown };
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const safetyStops = Array.isArray(body.safety_stops) ? body.safety_stops.filter((x): x is string => typeof x === 'string' && x !== '') : [];
    return { finalized: true, usd: num(body.usd), requests: num(body.requests), unpriced: num(body.unpriced), undrained: num(body.undrained), meteringErrors: num(body.metering_errors),
      ...(typeof body.last_metering_error === 'string' ? { lastMeteringError: body.last_metering_error } : {}), ...(safetyStops.length ? { safetyStops } : {}) };
  } catch (e) {
    return { ...none, lastMeteringError: 'finalize request failed: ' + ((e as Error)?.message ?? String(e)).slice(0, 200) };
  }
}

type TicketClass = ReturnType<typeof classify>;
type TicketUsage = NonNullable<WeekTicketTrial['usage']>;

/** A decided attempt, which is never rerun: scored, a safety stop, a harness error, or a lease stop (HE-WEEK-009). */
export const attemptIsFinal = (r: { status: WeekTicketTrial['status']; stop_code: string | null }): boolean =>
  r.status === 'scored' || r.status === 'harness_error' || r.status === 'safety_stop' || r.stop_code === 'HE-WEEK-009';

/** One attempt's verdict and usage after its slot's meter was finalized. classify's verdict stands whenever it decided the
 *  attempt: scored, safety_stop and harness_error are final, and a lease stop (HE-WEEK-009) is never rerun, so a metering
 *  problem never turns one of them into a retryable error. Only an attempt with no decided verdict (an infra or model
 *  error) becomes infra_error HE-PROXY-003, and only when finalize failed or the proxy reported metering errors; requests
 *  still in flight at finalize (an agent timeout during a long generation) are not a failure by themselves.
 *  usage is never less than any source knows: the usage log, the finalized meter, and, when the meter is not clean, the
 *  ledger's entries for the key (settled ones at their charge, open ones at their reservation). meteringError says what
 *  was off, for the record's metering_error; null when the meter was clean and agrees with the usage log.
 *  logReadError (usageOf): the usage log could not be read or a line of it could not be parsed, so its sums may be short;
 *  the verdict stands as above, the ledger is read as for an unclean meter, and the error is kept in meteringError. */
export function reconcileTicketMetering(o: { cls: TicketClass; logUsage: TicketUsage | null; fin: FinalizedMeter | null; ledger?: { usd: number; requests: number } | null; ledgerError?: string | null; logReadError?: string | null; settleNote?: string | null }): { cls: TicketClass; usage: TicketUsage | null; meteringError: string | null } {
  const { cls, fin } = o;
  const logNote = [o.logReadError ? 'the usage log could not be read in full: ' + o.logReadError : null, o.settleNote ?? null].filter(Boolean).join('; ') || null;
  if (!fin) return { cls, usage: o.logUsage, meteringError: logNote ? logNote.slice(0, 600) : null };
  const log: TicketUsage = o.logUsage ?? { requests: 0, input_tokens: 0, output_tokens: 0, usd: 0 };
  // A usage log that could not be read in full is not a clean meter either: the ledger is read for what its lines lack.
  const unclean = !fin.finalized || fin.meteringErrors > 0 || fin.undrained > 0 || !!logNote;
  const ledger = unclean ? o.ledger ?? null : null;
  const usage: TicketUsage = { ...log, requests: Math.max(log.requests, fin.requests, ledger?.requests ?? 0), usd: Math.max(log.usd, fin.usd, ledger?.usd ?? 0) };
  const notes: string[] = [];
  if (!fin.finalized) notes.push(fin.lastMeteringError ?? 'finalize failed');
  else if (fin.meteringErrors > 0) notes.push(fin.meteringErrors + ' metering error(s) at the proxy' + (fin.lastMeteringError ? ': ' + fin.lastMeteringError : ''));
  if (fin.undrained > 0) notes.push(fin.undrained + ' request(s) still in flight at finalize, counted at their ledger reservation');
  if (logNote) notes.push(logNote);
  if (fin.usd > log.usd + 1e-6) notes.push('the usage log holds $' + log.usd.toFixed(6) + ' of the meter\'s $' + fin.usd.toFixed(6));
  if (unclean && !ledger) notes.push('the ledger was not read for this key' + (o.ledgerError ? ' (' + o.ledgerError + ')' : ''));
  if (!fin.finalized && !ledger && log.requests === 0) notes.push('neither the usage log nor the meter establishes the charge');
  const meterFailed = !fin.finalized || fin.meteringErrors > 0;
  return { cls: !attemptIsFinal(cls) && meterFailed ? { status: 'infra_error', stop_code: 'HE-PROXY-003' } : cls, usage, meteringError: notes.length ? notes.join('; ').slice(0, 600) : null };
}

async function stopServices(s: Services) {
  try { await fetch(s.brokerUrl + '/unbind-all', { method: 'POST' }); } catch { /* broker gone */ }
  s.broker.kill(); s.proxy.kill();
  await Promise.all([s.broker.exited, s.proxy.exited]);
  ownGroupPids.delete(s.broker.pid);
  ownGroupPids.delete(s.proxy.pid);
}

function ledgerKeyToWeekRun(ledgerRunId: string, runId?: string): string | null {
  if (runId) {
    const prefix = runId + ':';
    if (!ledgerRunId.startsWith(prefix)) return null;
    const parts = ledgerRunId.slice(prefix.length).split(':');
    return parts.length === 3 ? parts.join('/') : null;
  }
  const parts = ledgerRunId.split(':');
  return parts.length >= 4 ? parts.slice(-3).join('/') : null;
}

/** Every durable spend ledger under the run's folder on this machine: one per shard, where startServices puts it
 *  (<runDir>/shards/<shard>/ledger.sqlite), and <runDir>/ledger.sqlite when an older layout left one. */
function runLedgerFiles(runDir: string): string[] {
  const files: string[] = [];
  const shards = join(runDir, 'shards');
  for (const s of existsSync(shards) ? readdirSync(shards).sort() : []) {
    for (const name of ['ledger.sqlite', 'preflight-api-ledger.sqlite']) {
      const f = join(shards, s, name);
      if (existsSync(f)) files.push(f);
    }
  }
  const legacy = join(runDir, 'ledger.sqlite');
  if (existsSync(legacy)) files.push(legacy);
  return files;
}

/** How many trial records a week-run's own records/trials.jsonl holds under runDir (0 when the file is missing or empty). */
function recordedTrials(runDir: string, key: string): number {
  const f = join(runDir, ...key.split('/'), 'records', 'trials.jsonl');
  if (!existsSync(f)) return 0;
  let n = 0;
  for (const l of readFileSync(f, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try { const v = JSON.parse(l); if (v && typeof v === 'object' && !Array.isArray(v)) n++; } catch { /* a cut-off line is not a record */ }
  }
  return n;
}

/** The run's metered spend by week-run, split into look and rest: for each week-run the largest of what any shard ledger
 *  under runDir holds for its lease and the sum of its usage log. It reads this machine's run folder only, so
 *  run_spend_stop_usd is a single-host stop over the shards under runDir (plus go.look_metered_usd, effectiveRunSpend);
 *  shards on other machines are the controller's to stop. */
function splitRunSpend(runDir: string, halfWay?: ReadonlySet<string>, runId?: string): { look: number; rest: number; coveredLook: Set<string> } {
  const byWr = new Map<string, number>();
  const coveredLook = new Set<string>();
  // A look week-run's spend is covered locally only by a spend source (a ledger lease, or a usage log with at least one
  // line) together with its own records/trials.jsonl holding at least one trial. An empty or partly copied usage log,
  // or one with no trial record beside it, still adds what it holds to the sum and covers nothing (HE-WEEK-012 follows).
  const spendSource = new Set<string>();
  for (const ledgerFile of runLedgerFiles(runDir)) {
    let ledgerTotals = new Map<string, number>();
    try {
      const isPreflightLedger = basename(ledgerFile) === 'preflight-api-ledger.sqlite';
      ledgerTotals = readLedgerRunSpend(ledgerFile, isPreflightLedger ? undefined : (runId ? runId + ':' : undefined));
    } catch (e) {
      stop('HE-WEEK-009', 'could not read durable spend ledger ' + ledgerFile + ': ' + ((e as Error)?.message ?? String(e)));
    }
    for (const [lRunId, usd] of ledgerTotals) {
      const wrKey = ledgerKeyToWeekRun(lRunId, runId);
      if (!wrKey) {
        byWr.set('__ledger__/' + lRunId, Math.max(byWr.get('__ledger__/' + lRunId) ?? 0, usd));
        continue;
      }
      byWr.set(wrKey, Math.max(byWr.get(wrKey) ?? 0, usd));
      spendSource.add(wrKey);
    }
  }
  for (const cell of existsSync(runDir) ? readdirSync(runDir) : []) {
    if (cell === 'shards') continue;
    const cellDir = join(runDir, cell);
    if (!statSync(cellDir).isDirectory()) continue;
    for (const win of readdirSync(cellDir)) {
      const winDir = join(cellDir, win);
      if (!statSync(winDir).isDirectory()) continue;
      for (const r of readdirSync(winDir)) {
        const wrDir = join(winDir, r);
        if (!statSync(wrDir).isDirectory()) continue;
        const f = join(wrDir, 'records', 'proxy-usage.ndjson');
        const key = cell + '/' + win + '/' + r;
        if (existsSync(f)) {
          let usd = 0;
          let usageLines = 0;
          try {
            for (const l of readFileSync(f, 'utf8').split('\n').filter(Boolean)) { const u = JSON.parse(l).actual_usd; if (typeof u === 'number' && Number.isFinite(u) && u > 0) usd += u; usageLines++; }
          } catch (e) {
            stop('HE-WEEK-009', 'could not parse proxy usage log ' + f + ': ' + ((e as Error)?.message ?? String(e)));
          }
          byWr.set(key, Math.max(byWr.get(key) ?? 0, usd));
          if (usageLines > 0) spendSource.add(key);
        }
      }
    }
  }
  for (const key of halfWay ?? []) if (spendSource.has(key) && recordedTrials(runDir, key) > 0) coveredLook.add(key);
  let look = 0;
  let rest = 0;
  for (const [key, usd] of byWr) {
    if (halfWay?.has(key)) look += usd;
    else rest += usd;
  }
  return { look, rest, coveredLook };
}

/** The run's metered spend so far, over every week-run of every shard under the run's folder on this machine (per week-run,
 *  the max of its usage log and the shard ledgers under <runDir>/shards/). */
export function runSpend(runDir: string, runId?: string): number {
  const s = splitRunSpend(runDir, undefined, runId);
  return s.look + s.rest;
}

/** Effective run-wide metered spend for run_spend_stop_usd enforcement: combines durable SQLite ledger totals with usage
 *  logs per week-run, carries forward go.look_metered_usd without double counting on --phase rest, and fails closed when
 *  local look records are incomplete and look_metered_usd is missing. Single-host by design: it sees the shards under
 *  runDir on this machine and the look total the go file carries, nothing on other machines; a run spread over several
 *  VMs is stopped run-wide by the controller (the halt file and the go file), not by a lock shared between shards. */
export function effectiveRunSpend(runDir: string, o: { phase: 'look' | 'rest' | null; halfWay: ReadonlySet<string>; go: WeekGo | null; runSpendStopUsd: number | undefined; runId?: string }): number {
  const local = splitRunSpend(runDir, o.halfWay, o.runId);
  if (o.phase === 'rest' && o.runSpendStopUsd !== undefined) {
    if (o.go?.look_metered_usd !== undefined) return Math.max(o.go.look_metered_usd, local.look) + local.rest;
    const missing = [...o.halfWay].filter((k) => !local.coveredLook.has(k));
    if (missing.length > 0) {
      stop('HE-WEEK-012', 'this plan sets run_spend_stop_usd ($' + o.runSpendStopUsd + '), and ' + missing.length + ' of ' + o.halfWay.size
        + ' look week-run(s) have no local spend record (' + missing.slice(0, 3).join(', ') + '); pass --look-metered-usd when generating the --go receipt');
    }
  }
  return local.look + local.rest;
}

/** True when persisted spend has reached or crossed the between-ticket spend stop for a week-run. */
export function shouldStopForSpend(spentUsd: number, spendStopUsd: number | undefined): boolean {
  return spendStopUsd !== undefined && spentUsd >= spendStopUsd;
}

/** The week-run's metered spend so far: max of usage-log sum and SQLite ledger committed spend for this lease. A ledger
 *  that is there and cannot be read stops the week-run (HE-WEEK-009), as in splitRunSpend: it may hold open reservations
 *  the usage log lacks, so falling back to the log could start another paid ticket past spend_stop_usd. */
export function spendOf(s: Pick<Services, 'usage' | 'ledger' | 'leaseRun'>): number {
  let logUsd = 0;
  const hasLedger = existsSync(s.ledger);
  if (existsSync(s.usage)) {
    let text = '';
    try { text = readFileSync(s.usage, 'utf8'); } catch (e) {
      if (!hasLedger) stop('HE-WEEK-009', 'could not read proxy usage log ' + s.usage + ': ' + ((e as Error)?.message ?? String(e)));
    }
    for (const l of text.split('\n')) {
      if (!l.trim()) continue;
      try {
        const v = JSON.parse(l);
        if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.actual_usd === 'number' && Number.isFinite(v.actual_usd) && v.actual_usd > 0) logUsd += v.actual_usd;
      } catch {
        // A torn line (proxy killed mid-write) is covered by SQLite's durable committed_usd; stop only when no ledger exists.
        if (!hasLedger) stop('HE-WEEK-009', 'could not parse proxy usage log ' + s.usage + ' and no durable ledger exists');
      }
    }
  }
  let ledgerUsd = 0;
  if (hasLedger) {
    try {
      ledgerUsd = ledgerStatus({ ledgerPath: s.ledger, runId: s.leaseRun }).run?.committed_usd ?? 0;
    } catch (e) {
      stop('HE-WEEK-009', 'could not read durable spend ledger ' + s.ledger + ': ' + ((e as Error)?.message ?? String(e)));
    }
  }
  return Math.max(logUsd, ledgerUsd);
}

/** One slot's view of the usage log. It never throws: every line that parses is kept, and a read error or a line that is
 *  not a JSON object (a final line cut off mid-write) is reported in logReadError, for reconcileTicketMetering. */
export function usageOf(s: Pick<Services, 'usage'>, key: string) {
  const lines: any[] = [];
  let logReadError: string | null = null;
  if (existsSync(s.usage)) {
    let text = '';
    try { text = readFileSync(s.usage, 'utf8'); }
    catch (e) { logReadError = 'could not read ' + s.usage + ': ' + ((e as Error)?.message ?? String(e)).slice(0, 200); }
    let bad = 0;
    for (const [i, l] of text.split('\n').entries()) {
      if (!l.trim()) continue;
      try {
        const v = JSON.parse(l);
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a JSON object');
        lines.push(v);
      } catch (e) {
        if (bad++ === 0) logReadError = 'line ' + (i + 1) + ' of ' + s.usage + ' is not a usage line (' + ((e as Error)?.message ?? String(e)).slice(0, 120) + ')';
      }
    }
    if (bad > 1) logReadError += ', and ' + (bad - 1) + ' more line(s)';
  }
  const mine = lines.filter((l) => l.key === key);
  const failures = mine.filter((l) => l.outcome === 'failed' || (typeof l.status === 'number' && (l.status >= 500 || l.status === 429))).length;
  const leaseRefusals = mine.filter((l) => l.outcome === 'refused' && /would take this run to \$[\d.]+, over its \$[\d.]+ budget/.test(l.reason ?? '')).length;
  const safetyStops = safetySignals(mine);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return { leaseRefusals, safetyStops, logReadError, usage: { requests: mine.filter((l) => l.outcome !== 'refused').length, input_tokens: mine.reduce((n, l) => n + num(l.input_tokens), 0), output_tokens: mine.reduce((n, l) => n + num(l.output_tokens), 0), usd: mine.reduce((n, l) => n + num(l.actual_usd), 0) }, failures };
}

/** The provider safety stops in one slot's usage lines: the proxy's safety_stop field, or a non-2xx answer whose error code or
 *  type names cyber_policy, content_filter or content_policy (OpenAI's refusals arrive as errors, not as a finish). */
export function safetySignals(lines: Array<{ safety_stop?: string; status?: number; error_body?: unknown; error_text?: string }>): string[] {
  const out: string[] = [];
  for (const l of lines) {
    if (l.safety_stop && l.safety_stop !== UNSPECIFIED_BLOCK) { out.push(l.safety_stop); continue; }
    if (typeof l.status !== 'number' || l.status < 400) continue;
    const m = /\b(cyber_policy\w*|content_filter\w*|content_policy\w*)\b/.exec(JSON.stringify(l.error_body ?? null) + ' ' + (l.error_text ?? ''));
    if (m) out.push('error:' + m[1]);
  }
  return out;
}

/** The safety stops of one attempt from its usage lines and from the proxy's meter for the key. The two views name the same
 *  stops when every line was written, so a stop is added from the meter only when the log holds fewer of it. */
export function mergeSafetyStops(fromLog: string[], fromMeter: string[]): string[] {
  const out = [...fromLog];
  const unmatched = [...fromLog];
  for (const s of fromMeter) {
    const i = unmatched.indexOf(s);
    if (i >= 0) unmatched.splice(i, 1);
    else out.push(s);
  }
  return out.filter((s) => s !== UNSPECIFIED_BLOCK);
}

/** A safety stop the proxy cannot see: OpenAI's cybersecurity flag arrives as an error event inside a 200 stream, and Codex
 *  ends the turn with it (turn.failed). Read from Codex's own event output; nothing else counts. */
export function harnessSafetySignals(codexEvents: string): string[] {
  return /"type":"turn\.failed","error":\{"message":"This content was flagged for possible cybersecurity risk/.test(codexEvents) ? ['codex:cyber_flag'] : [];
}

const readJson = (p: string) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };

/**
 * Returns true if a week-run still has unpaid model tickets to execute, or false if its
 * persisted records/trials.jsonl is already terminally stopped (incomplete) or finished
 * (all planned tickets scored/harness_error/safety_stop, needing at most backup reconciliation).
 */
export function weekRunNeedsWork(runRoot: string, wr: WeekRun, plan: WeekPlan): boolean {
  const win = plan.windows[wr.window];
  if (!win) return true;
  const trialsFile = join(runRoot, wr.cell.id, wr.window, 'r' + wr.run, 'records', 'trials.jsonl');
  if (!existsSync(trialsFile)) return true;
  let done: WeekTicketTrial[];
  try {
    done = readFileSync(trialsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as WeekTicketTrial);
  } catch {
    return true;
  }
  if (done.some((t) => t.status === 'incomplete')) return false;
  const todo = wr.tickets ? win.tickets.filter((t) => wr.tickets!.includes(t.k)) : win.tickets;
  const finalKs = new Set(done.filter((t) => t.status === 'scored' || t.status === 'harness_error' || t.status === 'safety_stop').map((t) => t.k));
  return finalKs.size < todo.length;
}

async function weekRun(c: Ctx, wr: WeekRun) {
  const win = c.plan.windows[wr.window]!;
  const isQm = wr.cell.harness === 'qm';
  const img = isQm ? c.images[wr.window]!.qm! : c.images[wr.window]!.harness;
  const base = join(c.a.root, c.plan.prereg.run_id, wr.cell.id, wr.window, 'r' + wr.run);
  const work = join(base, 'work'), home = join(base, 'home'), records = join(base, 'records');
  for (const d of [work, home, records, join(records, 'jobs'), join(records, 'tasks'), join(records, 'job-configs'), join(records, 'carry')]) mkdirSync(d, { recursive: true });
  const extra = isQm ? ['qm-state'] : [];
  if (isQm) mkdirSync(join(base, 'qm-state'), { recursive: true, mode: 0o700 });
  const trialsFile = join(records, 'trials.jsonl');
  const done: WeekTicketTrial[] = existsSync(trialsFile) ? readFileSync(trialsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const final = done.filter((t) => t.status === 'scored' || t.status === 'harness_error' || t.status === 'safety_stop');
  const todo = wr.tickets ? win.tickets.filter((t) => wr.tickets!.includes(t.k)) : win.tickets;
  const shardFile = join(c.dir, 'trials.jsonl');
  const inShard = new Set(existsSync(shardFile) ? readFileSync(shardFile, 'utf8').split('\n').filter(Boolean) : []);
  for (const l of existsSync(trialsFile) ? readFileSync(trialsFile, 'utf8').split('\n').filter(Boolean) : []) if (!inShard.has(l)) appendFileSync(shardFile, l + '\n');
  const backupRoot = c.a.backupDir ?? join(c.dir, 'backup');
  const backup = join(backupRoot, wr.key.replaceAll('/', '__'));
  mkdirSync(backup, { recursive: true });
  const meta = join(base, 'week-run.json');
  const priorMeta = readJson(meta);
  if (priorMeta?.machine && priorMeta.machine !== c.machine) stop('HE-WEEK-002', wr.key + ': started on machine ' + priorMeta.machine + ', not ' + c.machine + '; a week-run never moves');
  const otherMachine = done.find((r) => r.machine && r.machine !== c.machine)?.machine;
  if (otherMachine) stop('HE-WEEK-002', wr.key + ': has recorded trials from machine ' + otherMachine + ', not ' + c.machine + '; a week-run never moves');
  const startedAt = priorMeta?.week_start ?? now().replace(/\.\d{3}Z$/, 'Z');
  if (!existsSync(meta)) writeFileSync(meta, JSON.stringify({ week_run: wr.key, week_start: startedAt, commit: c.commit, machine: c.machine, image: img }, null, 2) + '\n');
  const restore = (k: number, why: string) => {
    const script = restoreScript('/wr', k, extra);
    const r = helper(c, img, [[base, '/wr']], script, 1_800_000);
    if (r.code !== 0) stop('HE-WEEK-005', wr.key + ': restoring the state after ticket ' + k + ' failed (' + why + ', run.log)');
    say(c, wr.key + ': restored the state after ticket ' + k + ' (' + why + ')');
  };
  const backupNow = (k: number, file: string, required = false) => {
    const owner = process.getuid!() + ':' + process.getgid!();
    const bk = helper(c, img, [[base, '/wr', 'ro'], [backup, '/backup']], ['set -e', 'cd /backup', 'rm -f .' + file,
      'tar -C /wr -czf .' + file + ' work home records ' + extra.join(' ') + ' || [ $? = 1 ]', 'chown ' + owner + ' .' + file, 'chmod 600 .' + file, 'mv .' + file + ' ' + file,
      'echo "backup: $(stat -c %s ' + file + ') $(sha256sum ' + file + ' | cut -c1-64)"', 'ls -1t after-t*.tgz | tail -n +3 | xargs -r rm -f'].join('\n'), 1_800_000);
    const m = /^backup: (\d+) ([0-9a-f]{64})$/m.exec(bk.out);
    if ((bk.code !== 0 || !m) && required) stop('HE-WEEK-005', wr.key + ': the backup of the last ticket (' + k + ') failed (run.log); the shard is not finished until it succeeds, so resume it');
    if (bk.code !== 0 || !m) say(c, wr.key + ': the backup after ticket ' + k + ' failed (run.log); the run goes on');
    else appendFileSync(join(backupRoot, 'index.jsonl'), JSON.stringify({ week_run: wr.key, k: k, file: wr.key.replaceAll('/', '__') + '/' + file, bytes: Number(m[1]), sha256: m[2], at: now() }) + '\n');
  };
  const backedUp = (k: number) => existsSync(join(backupRoot, 'index.jsonl')) && readFileSync(join(backupRoot, 'index.jsonl'), 'utf8').split('\n')
    .some((l) => { try { const x = JSON.parse(l); return x.week_run === wr.key && x.k === k && existsSync(join(backupRoot, x.file)) && statSync(join(backupRoot, x.file)).size === x.bytes; } catch { return false; } });
  const firstInc = done.find((t) => t.status === 'incomplete');
  if (firstInc) {
    for (const rest of todo.filter((x) => x.k >= firstInc.k && !done.some((d) => d.k === x.k && d.status === 'incomplete'))) {
      const inc = { ...firstInc, ticket_id: rest.ticket_id, k: rest.k, base_commit: rest.base_commit, merge_commit: rest.merge_commit };
      appendFileSync(trialsFile, JSON.stringify(inc) + '\n');
      appendFileSync(shardFile, JSON.stringify(inc) + '\n');
    }
    if (!backedUp(firstInc.k)) backupNow(firstInc.k, 'stop-t' + firstInc.k + '.tgz', true);
    return say(c, wr.key + ': stopped earlier at ticket ' + firstInc.k + ', skipped');
  }
  if (new Set(final.map((t) => t.k)).size === todo.length) {
    const lastK = todo[todo.length - 1]!.k;
    if (!backedUp(lastK)) backupNow(lastK, 'after-t' + lastK + '.tgz', true);
    return say(c, wr.key + ': finished earlier, skipped');
  }
  let lastScored = Math.max(0, ...done.filter((t) => t.status === 'scored' || t.status === 'safety_stop').map((t) => t.k));
  const lastFinal = Math.max(0, ...final.map((t) => t.k));
  const snapshot = (k: number) => {
    const script = ['set -euo pipefail', 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="*"', 'S=/wr/.state; rm -rf $S/next; mkdir -p $S/next',
      'cp -a /wr/work $S/next/work; cp -a /wr/home $S/next/home; ' + extra.map((x) => 'cp -a /wr/' + x + ' $S/next/' + x + '; ').join('') + 'echo ' + k + ' > $S/next/k; rm -rf $S/cur; mv $S/next $S/cur',
      'echo "week-snapshot: k=' + k + ' head=$(git -C /wr/work/' + q(win.repo) + ' rev-parse HEAD 2>/dev/null || echo none) home_files=$(find /wr/home -xdev | wc -l)"'].join('\n');
    const r = helper(c, img, [[base, '/wr']], script, 1_800_000);
    if (r.code !== 0) stop('HE-WEEK-005', wr.key + ': the snapshot after ticket ' + k + ' failed (run.log)');
    const m = /head=(\S+) home_files=(\d+)/.exec(r.out);
    return { work_head: m && m[1] !== 'none' ? m[1]! : null, home_files: m ? Number(m[2]) : null };
  };
  const weekMountsList = wr.cell.harness === 'qm' ? [work, home, join(base, 'qm-state')] : [work, home];
  const preClean = stopJobContainers(weekMountsList, (cmd) => sh(cmd, { log: c.log, timeoutMs: 60_000 }));
  if (preClean.removed.length) say(c, wr.key + ': removed ' + preClean.removed.length + ' leftover Docker container(s) holding week-run mounts before start');
  if (!preClean.ok) stop('HE-WEEK-005', wr.key + ': leftover Docker container(s) still hold week-run mounts before start (' + (preClean.error ?? preClean.remaining.join(', ')) + ')');
  if (lastScored === 0 && !existsSync(join(base, '.state', 'cur'))) {
    const seeded = helper(c, img, [[home, '/seed']], 'cp -a /root/. /seed/ && echo seeded');
    if (seeded.code !== 0) stop('HE-WEEK-005', wr.key + ': seeding the home folder from the image failed');
    if (win.history_dir) {
      const hist = helper(c, img, [[home, '/seed'], [win.history_dir, '/history', 'ro']], 'rm -rf /seed/team-history && cp -r /history /seed/team-history && chmod -R a+rX /seed/team-history && echo "history: $(ls /seed/team-history | wc -l) files"');
      if (hist.code !== 0) stop('HE-WEEK-005', wr.key + ': copying the background folder to ~/team-history failed');
      say(c, wr.key + ': ' + hist.out.trim().split('\n').pop());
    }
    snapshot(0);
  } else {
    const curFile = join(base, '.state', 'cur', 'k');
    const curK = existsSync(curFile) ? Number(readFileSync(curFile, 'utf8').trim()) : null;
    const last = done[done.length - 1];
    if (curK !== lastScored && last && last.k === lastScored && (last.status === 'scored' || last.status === 'safety_stop')) {
      say(c, wr.key + ': the snapshot holds ticket ' + curK + ', but ticket ' + lastScored + ' was journaled last; nothing ran after it, so its snapshot is taken again from the live folders');
      snapshot(lastScored);
    }
    restore(lastScored, c.a.resume ? 'resume' : 'continue');
  }

  if (shuttingDown) return;
  const services = await startServices(c, wr, records, done.length === 0);
  const spendStop = spendStopOf(c.plan.prereg, wr.cell);
  const stopForSpend = (remaining: WeekTicket[], afterK: number, spent: number, template?: WeekTicketTrial) => {
    const why = 'the week-run spent $' + spent.toFixed(2) + ', past its spend stop $' + spendStop + '; the week-run stops here';
    const ts = now();
    for (const rest of remaining) {
      const baseRec: WeekTicketTrial = template
        ? buildIncompleteTicketRow(template, {
            ticket_id: rest.ticket_id,
            k: rest.k,
            attempt: 1,
            stop_code: 'HE-WEEK-009',
            error: why,
            base_commit: rest.base_commit,
            merge_commit: rest.merge_commit,
            stopped_at: ts,
          })
        : { schema: 'week-ticket-trial/1', run_id: c.plan.prereg.run_id, week_run: wr.key, cell: wr.cell.id, harness: wr.cell.harness, model: wr.cell.model, arm: wr.cell.arm, window: wr.window,
          run: wr.run, ticket_id: rest.ticket_id, k: rest.k, attempt: 1 as const, status: 'incomplete' as const, stop_code: 'HE-WEEK-009', error: why, base_commit: rest.base_commit, merge_commit: rest.merge_commit,
          started_at: ts, ended_at: ts, wall_seconds: 0, grade: null, reward: null, solved: null, timed_out: false, usage: null, harbor: { job: '', trial: null, exception: null },
          instruction_sha256: '', feedback_from: null, told: told(wr.cell.harness, wr.cell.arm) !== null, carry: [], state: { work_head: null, home_files: null, restored_from: null }, setup: null, commit: c.commit, machine: c.machine,
          reward_channels: null };
      appendFileSync(trialsFile, JSON.stringify(baseRec) + '\n');
      appendFileSync(join(c.dir, 'trials.jsonl'), JSON.stringify(baseRec) + '\n');
    }
    backupNow(afterK, 'stop-t' + afterK + '.tgz', true);
    say(c, wr.key + ': HE-WEEK-009 spend stop after ticket ' + afterK + ' ($' + spent.toFixed(2) + ' of $' + spendStop + '); tickets ' + remaining[0]!.k + '..' + todo[todo.length - 1]!.k + ' are incomplete');
  };
  let prevGrade: WeekGrade | null = lastFinal && lastFinal === lastScored ? done.filter((t) => (t.status === 'scored' || t.status === 'safety_stop') && t.k === lastScored).pop()?.grade ?? null : null;
  const priorGradesByK = new Map<number, { ticket_id: string; grade: WeekGrade }>();
  const completedTicketKs = new Set<number>();
  for (const row of done) {
    if (row.status === 'scored' || row.status === 'safety_stop') {
      completedTicketKs.add(row.k);
    }
    if (row.status === 'scored' && isGrade(row.grade) && row.grade.ticket_id === row.ticket_id) {
      priorGradesByK.set(row.k, { ticket_id: row.ticket_id, grade: row.grade });
    }
  }
  const priorGradesList = () => [...priorGradesByK.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  try {
    for (const t of todo.filter((x) => x.k > lastFinal)) {
      if (shuttingDown) return;
      if (spendStop !== undefined) {
        const preSpent = spendOf(services);
        if (shouldStopForSpend(preSpent, spendStop)) {
          stopForSpend(todo.filter((x) => x.k >= t.k), Math.max(lastScored, lastFinal), preSpent);
          return;
        }
      }
      const prior = done.filter((x) => x.k === t.k);
      const leaseHit = prior.find((x) => x.stop_code === 'HE-WEEK-009');
      let result: WeekTicketTrial | null = leaseHit ?? prior[prior.length - 1] ?? null;
      for (const attempt of ([1, 2] as const).filter((n) => n > prior.length && !leaseHit)) {
        if (shuttingDown) return;
        if (attempt === 2) {
          // When resuming directly at attempt 2 from a prior shard run, drain any leftover proxy holds before starting;
          // an in-process attempt 1 already waited for proxy settlement inside ticket() before committing trials.jsonl.
          if (prior.length > 0) {
            const settled = await waitForProxySettlement(services);
            if (!settled.ok) say(c, wr.key + ' ticket ' + t.k + ' resume pre-retry settlement check failed (' + settled.error + '); open reservations remain conservatively held');
            else if (settled.waited_ms > 0 || !settled.settled) {
              say(c, wr.key + ' ticket ' + t.k + ' resume pre-retry settlement: ' + (settled.settled
                ? 'in-flight reservations drained in ' + settled.waited_ms + 'ms'
                : settled.inflight + ' request(s) still in flight ($' + (settled.inflight_reserved_usd ?? 0).toFixed(2) + ' conservatively held) after ' + settled.waited_ms + 'ms'));
            }
          }
          restore(lastScored, 'rerun of ticket ' + t.k);
        }
        result = await ticket(c, { wr, win, t, attempt, base, work, home, records, img, services, prevGrade, priorGrades: priorGradesList(), priorCompletedTickets: completedTicketKs.size, plannedTickets: todo.length, weekStart: startedAt, stateK: lastScored });
        const completedAttempt = attemptIsFinal(result);
        if (shuttingDown && !completedAttempt) return;
        appendFileSync(trialsFile, JSON.stringify(result) + '\n');
        appendFileSync(join(c.dir, 'trials.jsonl'), JSON.stringify(result) + '\n');
        say(c, wr.key + ' ticket ' + t.k + ' attempt ' + attempt + ': ' + result.status + (result.stop_code ? ' ' + result.stop_code : '') + (result.solved === null ? '' : ' solved=' + result.solved));
        if (result.metering_error) say(c, wr.key + ' ticket ' + t.k + ' attempt ' + attempt + ': metering error (the verdict stands, usage is the largest known): ' + result.metering_error);
        if (shuttingDown) return;
        if (attemptIsFinal(result)) break;
      }
      if (result!.status === 'harness_error') {
        restore(lastScored, 'harness error on ticket ' + t.k + '; the next ticket starts from the state after the last scored one');
        prevGrade = null;
        continue;
      }
      if (result!.status !== 'scored' && result!.status !== 'safety_stop') {
        const leaseStop = result!.stop_code === 'HE-WEEK-009';
        const why = leaseStop ? 'ticket ' + t.k + ' hit the lease (the proxy refused a reservation the lease could not hold); the week-run stops here'
          : 'ticket ' + t.k + ' failed twice (' + (result!.stop_code ?? 'unknown') + '); the week-run stops here';
        for (const rest of todo.filter((x) => x.k >= t.k)) {
          const inc = buildIncompleteTicketRow(result!, {
            ticket_id: rest.ticket_id,
            k: rest.k,
            attempt: result!.attempt,
            stop_code: leaseStop ? 'HE-WEEK-009' : 'HE-WEEK-008',
            error: why,
            base_commit: rest.base_commit,
            merge_commit: rest.merge_commit,
          });
          appendFileSync(trialsFile, JSON.stringify(inc) + '\n');
          appendFileSync(join(c.dir, 'trials.jsonl'), JSON.stringify(inc) + '\n');
        }
        backupNow(t.k, 'stop-t' + t.k + '.tgz', true);
        say(c, wr.key + ': ' + (leaseStop ? 'HE-WEEK-009 ticket ' + t.k + ' hit the lease' : 'HE-WEEK-008 ticket ' + t.k + ' failed twice') + '; tickets ' + t.k + '..' + todo[todo.length - 1]!.k + ' are incomplete');
        return;
      }
      result!.state = { ...snapshot(t.k), restored_from: result!.state.restored_from };
      for (const f of [join(records, 'states.jsonl'), join(c.dir, 'states.jsonl')]) appendFileSync(f, JSON.stringify({ week_run: wr.key, k: t.k, attempt: result!.attempt, ...result!.state, at: now() }) + '\n');
      lastScored = t.k;
      backupNow(t.k, 'after-t' + t.k + '.tgz', t.k === todo[todo.length - 1]!.k);
      completedTicketKs.add(t.k);
      prevGrade = isGrade(result!.grade) && result!.grade.ticket_id === t.ticket_id ? result!.grade : null;
      if (result!.status === 'scored' && prevGrade) priorGradesByK.set(t.k, { ticket_id: t.ticket_id, grade: prevGrade });
      const next = todo.filter((x) => x.k > t.k);
      if (spendStop !== undefined && next.length) {
        const spent = spendOf(services);
        if (shouldStopForSpend(spent, spendStop)) {
          stopForSpend(next, t.k, spent, result!);
          return;
        }
      }
    }
    const lastK = todo[todo.length - 1]!.k;
    if (!backedUp(lastK)) backupNow(lastK, 'after-t' + lastK + '.tgz', true);
  } finally {
    await stopServices(services);
  }
}

async function ticket(c: Ctx, o: { wr: WeekRun; win: WeekWindow; t: WeekTicket; attempt: 1 | 2; base: string; work: string; home: string; records: string; img: string; services: Services; prevGrade: WeekGrade | null; priorGrades?: ReadonlyArray<{ ticket_id: string; grade: WeekGrade }>; priorCompletedTickets?: number; plannedTickets?: number; weekStart: string; stateK: number }): Promise<WeekTicketTrial> {
  const { wr, win, t, attempt, records } = o;
  const started = now();
  const t0 = performance.now();
  const job = wr.cell.id + '__a' + attempt + '__' + wr.window + '-r' + wr.run + '-t' + t.k;
  const prev = win.tickets.find((x) => x.k === t.k - 1) ?? null;
  const stateBase = win.tickets.find((x) => x.k === o.stateK)?.base_commit ?? null;
  const resSpec = weekContainerResources();
  const defaultInfra = buildTrialInfra({ startedAt: started, containerMemLimitMb: null, containerMemReservationMb: null, containerCpus: null, requestedMemLimitMb: resSpec.mem_limit_mb, requestedMemReservationMb: resSpec.mem_reservation_mb, requestedCpus: resSpec.cpus, oomKilled: null, inspectError: 'attempt ended before container inspection' });
  const record = (x: Partial<WeekTicketTrial>): WeekTicketTrial => ({
    schema: 'week-ticket-trial/1', run_id: c.plan.prereg.run_id, week_run: wr.key, cell: wr.cell.id, harness: wr.cell.harness, model: wr.cell.model, arm: wr.cell.arm, window: wr.window,
    run: wr.run, ticket_id: t.ticket_id, k: t.k, attempt, status: 'infra_error', stop_code: null, error: null, base_commit: t.base_commit, merge_commit: t.merge_commit, started_at: started,
    ended_at: now(), wall_seconds: Math.round((performance.now() - t0) / 100) / 10, grade: null, reward: null, solved: null, timed_out: false, usage: null, harbor: { job, trial: null, exception: null },
    instruction_sha256: '', feedback_from: prev && o.prevGrade ? prev.ticket_id : null, told: told(wr.cell.harness, wr.cell.arm, c.pin) !== null, carry: [],
    state: { work_head: null, home_files: null, restored_from: attempt === 2 ? 'after-t' + o.stateK : null }, setup: null, commit: c.commit, machine: c.machine, infra: defaultInfra, ...x });

  const later = win.tickets.filter((x) => x.k >= t.k).flatMap((x) => (x.k === t.k ? [x.merge_commit] : [x.base_commit, x.merge_commit])).filter((x) => x !== t.base_commit);
  const carryDir = join(records, 'carry', 't' + t.k + '-a' + attempt);
  mkdirSync(carryDir, { recursive: true });
  const script = resetScript({ workRoot: '/work', repo: win.repo, bundle: '/bundle', carry: '/carry', branch: win.default_branch, base: t.base_commit, prev: stateBase, origin: win.url, later: [...new Set(later)] });
  const reset = helper(c, o.img, [[o.work, '/work'], [t.bundle_file, '/bundle', 'ro'], [carryDir, '/carry']], script);
  writeFileSync(join(carryDir, 'reset.txt'), reset.out);
  const carry = [...reset.out.matchAll(/^carry (\S+) (\S+) (\d+)$/gm)].map((m) => ({ path: m[1]!, action: m[2] as WeekTicketTrial['carry'][number]['action'], added_lines: Number(m[3]) }));
  writeFileSync(join(carryDir, 'carry.json'), JSON.stringify({ ticket: t.k, attempt, base: t.base_commit, previous_base: stateBase, carry }, null, 1) + '\n');
  if (reset.code !== 0) {
    const code = /fail=(HE-WEEK-0\d\d)/.exec(reset.out)?.[1] ?? 'HE-WEEK-005';
    if (code === 'HE-WEEK-003') stop(code, wr.key + ' ticket ' + t.k + ': a later commit is reachable after the reset (' + carryDir + '/reset.txt)');
    return record({ status: 'infra_error', stop_code: code, error: 'reset: ' + (/week-reset: (.*)/.exec(reset.out)?.[1] ?? reset.out.trim().slice(-300)), carry });
  }

  const task = join(records, 'tasks', job);
  mkdirSync(join(task, 'tests'), { recursive: true });
  const text = readFileSync(t.instruction_file, 'utf8');
  const instr = instruction({ harness: wr.cell.harness, arm: wr.cell.arm, ticket: t, total: win.tickets.length, text, feedback: prev && o.prevGrade ? feedback(prev, o.prevGrade) : null, history: !!win.history_dir, pin: c.pin });
  const instrFile = join(task, 'instruction.md');
  writeFileSync(instrFile, instr);
  chmodSync(instrFile, 0o644);
  const isQm = wr.cell.harness === 'qm';
  const agentTimeout = c.plan.prereg.agent_timeout_sec + (isQm ? QM_MEMORY_WAIT_SEC + 300 : 0);
  const reasoningAudit = auditReasoningLimits(wr.cell.model, { timeoutSec: agentTimeout, maxOutputTokens: o.services.maxOut });
  if (!reasoningAudit.ok) say(c, wr.key + ' ticket ' + t.k + ' reasoning-limit audit: ' + reasoningAudit.warnings.join('; '));
  writeFileSync(join(task, 'task.toml'), taskToml({ image: o.img, workdir: win.workdir, agentTimeout, verifierTimeout: c.plan.prereg.verifier_timeout_sec, floorMemoryMb: resSpec.mem_reservation_mb, memoryMb: resSpec.mem_limit_mb, cpus: resSpec.cpus, hostRamMb: resSpec.host_ram_mb, hostCpus: resSpec.host_cpus }));
  if (t.task_dir) {
    if (sh(['cp', '-a', t.tests_dir + '/.', join(task, 'tests')]).code !== 0) stop('HE-WEEK-005', 'copying the grader ' + t.tests_dir + ' failed');
  } else {
    for (const f of readdirSync(t.tests_dir)) {
      if (f === 'hidden') continue;
      const src = join(t.tests_dir, f);
      if (statSync(src).isFile()) writeFileSync(join(task, 'tests', f), readFileSync(src));
    }
    for (const h of t.hidden_test_files) {
      mkdirSync(resolve(join(task, 'tests', h), '..'), { recursive: true });
      writeFileSync(join(task, 'tests', h), readFileSync(join(t.tests_dir, h)));
    }
    writeFileSync(join(task, 'tests', 'ticket.json'), JSON.stringify({ ...t, window: win.window, repo_dir: win.workdir }, null, 1) + '\n');
  }
  sh(['chmod', '+x', join(task, 'tests', 'test.sh')]);

  const [provider, model] = wr.cell.model.split(':') as [string, string];
  const inject = c.a.inject === wr.key + ':' + t.k && attempt === 1;
  const week = weekAgentKwarg({
    harness: wr.cell.harness, arm: wr.cell.arm, ticket: t.k, repo: win.workdir, origin: win.url, weekStart: o.weekStart,
    agentTimeoutSec: c.plan.prereg.agent_timeout_sec, injectFailure: inject,
    qm: isQm ? { state: join(o.base, 'qm-state'), thread: 'week-' + wr.key.replaceAll('/', '-'), memoryWaitSec: QM_MEMORY_WAIT_SEC, resourceLimits: { memory_reservation_mb: resSpec.mem_reservation_mb, memory_limit_mb: resSpec.mem_limit_mb, cpus: resSpec.cpus } } : undefined,
    gstackTarball: c.tarballs.gstack, gbrainTarball: c.tarballs.gbrain, pinFile: c.plan.prereg.pin,
  });
  const config = {
    job_name: job, jobs_dir: join(records, 'jobs'), n_attempts: 1, n_concurrent_trials: 1, quiet: true, retry: { max_retries: 0 },
    environment: { import_path: 'egress:WeekDockerEnvironment', delete: true, mounts: weekMounts({ work: o.work, home: o.home, instructionFile: isQm ? null : instrFile }),
      kwargs: { week: { repo: win.workdir, base_commit: t.base_commit, install: win.install, blocklist_add: [...new Set(win.egress_blocklist_add.map((h) => h.host))].filter((h) => !(c.pin.egress.blocklist as string[]).includes(h)), install_timeout_sec: 1800,
        sandbox_hygiene: weekSandboxHygiene(win.workdir, t.base_commit),
        resource_limits: { memory_reservation_mb: resSpec.mem_reservation_mb, memory_limit_mb: resSpec.mem_limit_mb, cpus: resSpec.cpus },
        ...(wr.cell.harness === 'qm' ? { cap_drop: ['CAP_NET_RAW'] } : {}) } } },
    agents: [{ name: 'frontier-' + wr.cell.harness, import_path: 'agents:' + CLASSES[wr.cell.harness], model_name: provider + '/' + model, override_setup_timeout_sec: SETUP_TIMEOUT_SEC,
      kwargs: { ...(wr.cell.harness === 'qm' ? {} : { version: c.pin.harnesses[wr.cell.harness] }), broker_url: o.services.brokerUrl, cell: wr.cell.id, attempt, week } }],
    tasks: [{ path: task }],
  };
  const cfg = join(records, 'job-configs', job + '.json');
  if (existsSync(join(records, 'jobs', job))) renameSync(join(records, 'jobs', job), join(records, 'jobs', job + '.stale-' + Date.now()));
  writeFileSync(cfg, JSON.stringify(config, null, 2) + '\n');
  const trialMounts = isQm ? [o.work, o.home, join(o.base, 'qm-state')] : [o.work, o.home];
  for (const m of trialMounts) activeContainerMounts.add(m);
  let h: { code: number };
  try {
    const harbor = spawn([join(c.a.venv, 'bin', 'harbor'), 'run', '-y', '-c', cfg], { cwd: records, env: { ...safeEnv(), PYTHONPATH: HERE }, log: join(records, 'harbor-' + job + '.log') });
    const harborOwnGroup = ownGroupPids.has(harbor.pid);
    let cancelHarborKill: () => void = () => {};
    let harborTimedOut = false;
    const limit = setTimeout(() => {
      harborTimedOut = true;
      cancelHarborKill = killProcessGroup(harbor, { ownGroup: harborOwnGroup });
    }, (c.plan.prereg.agent_timeout_sec + c.plan.prereg.verifier_timeout_sec + SETUP_TIMEOUT_SEC + 1800) * 1000);
    h = { code: await harbor.exited };
    clearTimeout(limit);
    if (!shuttingDown && (harborTimedOut || h.code !== 0)) {
      const drained = await drainProcessGroup(harbor.pid, { ownGroup: harborOwnGroup });
      const stopped = stopJobContainers(trialMounts, (cmd) => sh(cmd, { log: c.log, timeoutMs: 60_000 }));
      if (stopped.removed.length) say(c, wr.key + ' ticket ' + t.k + ' attempt ' + attempt + ': removed ' + stopped.removed.length + ' surviving Docker container(s) after Harbor ' + (harborTimedOut ? 'timeout' : 'exit ' + h.code));
      if (!drained) stop('HE-WEEK-005', wr.key + ' ticket ' + t.k + ': Harbor process group ' + harbor.pid + ' failed to drain after ' + (harborTimedOut ? 'timeout' : 'exit ' + h.code));
      if (!stopped.ok) stop('HE-WEEK-005', wr.key + ' ticket ' + t.k + ': surviving Docker container(s) still hold bind mounts after Harbor ' + (harborTimedOut ? 'timeout' : 'exit ' + h.code) + ' (' + (stopped.error ?? stopped.remaining.join(', ')) + ')');
    }
    cancelHarborKill();
    ownGroupPids.delete(harbor.pid);
  } finally {
    if (!shuttingDown) {
      for (const m of trialMounts) activeContainerMounts.delete(m);
    }
  }

  const jobDir = join(records, 'jobs', job);
  const trialName = existsSync(jobDir) ? readdirSync(jobDir).find((d) => existsSync(join(jobDir, d, 'result.json'))) ?? null : null;
  const trialDir = trialName ? join(jobDir, trialName) : null;
  const meterName = trialName ?? (existsSync(jobDir) ? readdirSync(jobDir).find((d) => statSync(join(jobDir, d)).isDirectory()) ?? null : null);
  // Unbind the finished trial's slot before draining so any container winding down after a Harbor timeout cannot
  // open new paid requests after settlement completes and trials.jsonl is written.
  const unbound = await unbindTrialSlots(o.services, meterName);
  if (!unbound.ok) say(c, wr.key + ' ticket ' + t.k + ' attempt ' + attempt + ' slot revocation not confirmed (' + unbound.error + '); the key is reconciled from the ledger');
  // Wait for any already-accepted in-flight proxy requests to settle BEFORE finalizeKey deletes the key's meter and
  // BEFORE reconcileTicketMetering writes trials.jsonl, so late-settling timed-out requests record true settled spend
  // and release lease headroom before any retry attempt or spend-stop check (fail-closed if still open past timeout).
  const settled = await waitForProxySettlement(o.services, { timeoutMs: DEFAULT_RETRY_SETTLE_WAIT_MS });
  if (!settled.ok) {
    say(c, wr.key + ' ticket ' + t.k + ' attempt ' + attempt + ' pre-finalize settlement check failed (' + settled.error + '); open reservations remain conservatively held');
  } else if (settled.waited_ms > 0 || !settled.settled) {
    say(c, wr.key + ' ticket ' + t.k + ' attempt ' + attempt + ' pre-finalize settlement: ' + (settled.settled
      ? 'in-flight reservations drained in ' + settled.waited_ms + 'ms'
      : settled.inflight + ' request(s) in flight, ' + (settled.open_entries ?? '?') + ' open ledger entry(s) ($' + (settled.inflight_reserved_usd ?? 0).toFixed(2) + ' conservatively held) after ' + settled.waited_ms + 'ms'));
  }
  const fin = meterName ? await finalizeKey(o.services, meterName) : null;
  const res = trialDir ? readJson(join(trialDir, 'result.json')) : null;
  const exc = res?.exception_info ? res.exception_info.exception_type + ': ' + String(res.exception_info.exception_message).slice(0, 500) : trialDir ? null : 'harbor exited ' + h.code + ' with no trial result';
  const grade = trialDir ? readJson(join(trialDir, 'verifier', 'week-grade.json')) : null;
  const settings = trialDir ? readJson(join(trialDir, 'agent', 'harness_settings.json')) : null;
  const proxyView = meterName ? usageOf(o.services, meterName) : { usage: null, failures: 0, leaseRefusals: 0, safetyStops: [] as string[], logReadError: null as string | null };
  const codexOut = trialDir && existsSync(join(trialDir, 'agent', 'codex.txt')) ? readFileSync(join(trialDir, 'agent', 'codex.txt'), 'utf8') : '';
  // The proxy's meter keeps the key's safety stops apart from the usage log, so one whose usage line was not written still counts.
  const u = { ...proxyView, safetyStops: [...mergeSafetyStops(proxyView.safetyStops, fin?.safetyStops ?? []), ...harnessSafetySignals(codexOut + '\n' + String(res?.exception_info?.exception_message ?? ''))] };
  // The ledger is read for the key only when the meter is not clean or the usage log could not be read in full: it then
  // holds what the meter or the usage log may lack.
  let ledgerKey: { usd: number; requests: number } | null = null;
  let ledgerError: string | null = null;
  const settleNote = !unbound.ok ? 'slot revocation not confirmed: ' + unbound.error
    : !settled.ok ? 'pre-finalize settlement check failed: ' + settled.error
    : !settled.settled ? 'pre-finalize settlement not verified (' + settled.inflight + ' in flight, ' + (settled.open_entries ?? '?') + ' open ledger entries)' : null;
  if (meterName && fin && (!fin.finalized || fin.meteringErrors > 0 || fin.undrained > 0 || u.logReadError || settleNote)) {
    try { ledgerKey = readLedgerKeySpend(o.services.ledger, o.services.leaseRun, meterName); }
    catch (e) { ledgerError = ((e as Error)?.message ?? String(e)).slice(0, 200); }
  }
  const mainContainerInfra = trialDir ? readJson(join(trialDir, 'container-infra.json')) : null;
  const qmCoreInfra = trialDir ? readJson(join(trialDir, 'qm-core-infra.json')) : null;
  const observedInfra = mergeWeekContainerInfra(mainContainerInfra, ...(isQm || qmCoreInfra ? [qmCoreInfra] : []));
  const oomKilled = detectWeekOomKilled(observedInfra, exc);
  const metered = reconcileTicketMetering({ cls: classify(grade, t.ticket_id, exc, u.failures, u.leaseRefusals, u.safetyStops.length, oomKilled), logUsage: u.usage, fin, ledger: ledgerKey, ledgerError, logReadError: u.logReadError, settleNote });
  const cls = metered.cls;
  const stopped = cls.status === 'safety_stop';
  const timedOut = (exc?.startsWith('AgentTimeoutError') ?? false) || (isGrade(grade) && grade.timed_out) || settings?.week?.qm?.turn_timed_out === true;
  const errText = cls.stop_code === 'HE-PROXY-003' ? 'metering reconciliation failed: ' + (metered.meteringError ?? 'unknown') + '; ' + (exc ?? 'no week-grade.json')
    : cls.stop_code === 'HE-WEEK-014' ? 'container OOMKilled=true (classified as infra_error, never model_failure)' + (exc ? '; ' + exc : '')
    : cls.status === 'scored' ? null : stopped ? 'provider safety stop: ' + u.safetyStops.join(', ') : exc ?? 'no week-grade.json';
  const validGrade = isGrade(grade) && grade.ticket_id === t.ticket_id ? grade : null;
  const countedGrade = cls.status === 'scored' ? validGrade : null;
  const wallSeconds = Math.round((performance.now() - t0) / 100) / 10;
  const infraRecord = buildTrialInfra({
    startedAt: started,
    containerMemLimitMb: observedInfra.container_mem_limit_mb,
    containerMemReservationMb: observedInfra.container_mem_reservation_mb,
    containerCpus: observedInfra.container_cpus,
    requestedMemLimitMb: resSpec.mem_limit_mb,
    requestedMemReservationMb: resSpec.mem_reservation_mb,
    requestedCpus: resSpec.cpus,
    oomKilled: observedInfra.oom_killed,
    inspectError: observedInfra.inspect_error,
  });
  // Safety stops (R95) are counted as scored and not solved even if provider stopped before verification.
  const rewardChannels = countedGrade
    ? buildWeekReward(countedGrade, { f2pTotal: t.f2p.length })
    : stopped
      ? validGrade
        ? { ...buildWeekReward(validGrade, { f2pTotal: t.f2p.length }), pass: false, reward: 0, overall_score: 0 }
        : buildWeekReward(null, { f2pTotal: t.f2p.length })
      : null;
  const trajectory = computeWeekTrajectory(o.priorGrades ?? [], countedGrade, t.ticket_id);
  const attemptCompleted = cls.status === 'scored' || cls.status === 'safety_stop' ? 1 : 0;
  const evalAxes = buildWeekEvalAxes({
    grade: countedGrade,
    reward: rewardChannels,
    usage: metered.usage,
    wallSeconds,
    trajectory,
    stepsCompleted: (o.priorCompletedTickets ?? (o.priorGrades?.length ?? 0)) + attemptCompleted,
    stepsPlanned: o.plannedTickets ?? win.tickets.length,
    setup: settings?.week ?? null,
  });
  return record({ status: cls.status, stop_code: cls.stop_code, error: errText, grade: validGrade, wall_seconds: wallSeconds,
    reward: res?.verifier_result?.rewards?.reward ?? null, solved: stopped ? false : validGrade ? validGrade.solved : null, timed_out: timedOut, usage: metered.usage,
    ...(metered.meteringError ? { metering_error: metered.meteringError } : {}),
    ...(stopped ? { safety_stops: u.safetyStops } : {}),
    infra: infraRecord, reward_channels: rewardChannels, trajectory, eval_axes: evalAxes,
    harbor: { job, trial: trialName, exception: exc }, instruction_sha256: sha256(instr), carry, setup: settings?.week ?? null });
}

export interface ShardManifest {
  schema: 'week-shard-manifest/1';
  run_id: string;
  shard: string;
  prereg: string;
  prereg_sha256: string;
  commit: string;
  dirty: boolean;
  machine: string;
  started_at: string;
  uncounted: string | null;
  fake_upstream: boolean;
  phase?: 'look' | 'rest' | 'all';
  rest_machine?: string;
  rest_started_at?: string;
  week_runs: string[];
  week_run_machines?: Record<string, string>;
}

function recordedWeekRunMachine(runRoot: string, key: string): string | null {
  const base = join(runRoot, ...key.split('/'));
  const meta = readJson(join(base, 'week-run.json'));
  if (typeof meta?.machine === 'string' && meta.machine) return meta.machine;
  const tf = join(base, 'records', 'trials.jsonl');
  if (existsSync(tf)) {
    for (const line of readFileSync(tf, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const m = (JSON.parse(line) as { machine?: unknown }).machine;
        if (typeof m === 'string' && m) return m;
      } catch { /* ignore partial trailing line */ }
    }
  }
  return null;
}

/** Validate and update a shard's manifest.json. Supports launching --phase rest on a fresh VM for disjoint second-half
 *  windows (with or without a synced look manifest.json) while still refusing any commit/mode/plan drift or mid-week-run
 *  host move (HE-WEEK-002). */
export function reconcileShardManifest(o: {
  manifestFile: string; runRoot: string; runId: string; shard: string; preregFile: string; preregSha: string;
  commit: string; dirty: boolean; machine: string; uncounted: string | null; fake: boolean;
  phase: 'look' | 'rest' | null; resume: boolean; weekRuns: string[]; go?: WeekGo | null; dryRun?: boolean;
}): { action: 'start' | 'resume' | 'phase_rest'; message: string; manifest: ShardManifest } {
  for (const key of o.weekRuns) {
    const host = recordedWeekRunMachine(o.runRoot, key);
    if (host && host !== o.machine) stop('HE-WEEK-002', key + ': started on machine ' + host + ', not ' + o.machine + '; a week-run never moves');
  }
  const checkGoProvenance = (requireAll: boolean) => {
    const g = o.go;
    if (requireAll && (!g || g.commit === undefined || g.dirty === undefined || g.uncounted === undefined || g.fake_upstream === undefined)) {
      stop('HE-WEEK-002', 'a fresh --phase rest start without a copied look manifest.json requires the --go receipt to bind commit, dirty, uncounted, and fake_upstream (or copy the look shard manifest.json first)');
    }
    if (!g) return;
    if (g.commit !== undefined && g.commit !== o.commit) stop('HE-WEEK-002', 'the go receipt binds look commit ' + g.commit + ', not this commit ' + o.commit + '; a second-half rest shard must run the same runner commit');
    if (g.dirty !== undefined && g.dirty !== o.dirty) stop('HE-WEEK-002', 'the go receipt binds look dirty=' + g.dirty + ', not dirty=' + o.dirty);
    if (g.uncounted !== undefined && (g.uncounted ?? null) !== o.uncounted) stop('HE-WEEK-002', 'the go receipt binds look --uncounted ' + (g.uncounted ?? 'unset') + ', not ' + (o.uncounted ?? 'unset'));
    if (g.fake_upstream !== undefined && g.fake_upstream !== o.fake) stop('HE-WEEK-002', 'the go receipt binds look fake_upstream=' + g.fake_upstream + ', not ' + o.fake);
  };
  if (!existsSync(o.manifestFile)) {
    if (o.resume) stop('HE-WEEK-002', 'nothing to resume: no ' + o.manifestFile);
    if (o.phase === 'rest') checkGoProvenance(true);
    const manifest: ShardManifest = {
      schema: 'week-shard-manifest/1', run_id: o.runId, shard: o.shard, prereg: o.preregFile, prereg_sha256: o.preregSha,
      commit: o.commit, dirty: o.dirty, machine: o.machine, started_at: now(), uncounted: o.uncounted, fake_upstream: o.fake,
      phase: o.phase ?? 'all', week_runs: [...o.weekRuns],
      week_run_machines: Object.fromEntries(o.weekRuns.map((k) => [k, o.machine])),
    };
    if (!o.dryRun) writeFileSync(o.manifestFile, JSON.stringify(manifest, null, 2) + '\n');
    const label = o.phase === 'rest' ? 'start (phase rest)' : 'start';
    return { action: o.phase === 'rest' ? 'phase_rest' : 'start', manifest, message: label + ': shard ' + o.shard + ', ' + o.weekRuns.length + ' week-run(s), commit ' + o.commit + (o.dirty ? ' (uncommitted changes)' : '') + ', machine ' + o.machine };
  }
  const m = JSON.parse(readFileSync(o.manifestFile, 'utf8')) as ShardManifest;
  // The file must be this shard's own manifest of this run: one copied from another shard or run is never adopted or rewritten.
  if (!m || typeof m !== 'object' || Array.isArray(m) || m.schema !== 'week-shard-manifest/1') stop('HE-WEEK-002', o.manifestFile + ' is not a week-shard-manifest/1 file (schema ' + String((m as ShardManifest | null)?.schema) + ')');
  if (m.run_id !== o.runId) stop('HE-WEEK-002', o.manifestFile + ' is the manifest of run ' + String(m.run_id) + ', not ' + o.runId);
  if (m.shard !== o.shard) stop('HE-WEEK-002', o.manifestFile + ' is the manifest of shard ' + String(m.shard) + ', not ' + o.shard);
  if (m.commit !== o.commit || m.dirty !== o.dirty) stop('HE-WEEK-002', 'the shard started on commit ' + m.commit + ' (dirty=' + m.dirty + '), not this commit ' + o.commit + ' (dirty=' + o.dirty + '); a week-run never moves');
  if ((m.uncounted ?? null) !== o.uncounted || m.fake_upstream !== o.fake || m.prereg_sha256 !== o.preregSha) stop('HE-WEEK-002', 'the shard started with --uncounted ' + (m.uncounted ?? 'unset') + ', fake upstream ' + m.fake_upstream + ' and plan ' + m.prereg_sha256 + '; a resume keeps the same mode and plan');
  if (o.phase === 'rest') checkGoProvenance(false);
  const priorMachines: Record<string, string> = m.week_run_machines
    ? { ...m.week_run_machines }
    : Object.fromEntries((m.week_runs ?? []).map((k) => [k, m.machine]));
  const disjointRest = o.phase === 'rest' && o.weekRuns.length > 0 && o.weekRuns.every((k) => !(k in priorMachines));
  if (disjointRest) {
    // Disjoint second-half week-runs join a look manifest only. One written by a rest start (phase rest) or by a start with
    // no phase (all) is another start's manifest, with other week-runs: it is not relabelled as this one's.
    if (m.phase !== 'look' && m.phase !== undefined) stop('HE-WEEK-002', o.manifestFile + ' was written by a --phase ' + String(m.phase) + ' start; disjoint --phase rest week-runs join only a look manifest');
    const mergedRuns = [...new Set([...(m.week_runs ?? []), ...o.weekRuns])];
    const mergedMachines = { ...priorMachines, ...Object.fromEntries(o.weekRuns.map((k) => [k, o.machine])) };
    const manifest: ShardManifest = { ...m, rest_machine: o.machine, rest_started_at: now(), week_runs: mergedRuns, week_run_machines: mergedMachines };
    if (!o.dryRun) writeFileSync(o.manifestFile, JSON.stringify(manifest, null, 2) + '\n');
    const moved = m.machine !== o.machine ? ' (look ran on machine ' + m.machine + ')' : '';
    return { action: 'phase_rest', manifest, message: 'phase rest: shard ' + o.shard + ', ' + o.weekRuns.length + ' disjoint week-run(s), commit ' + o.commit + ', machine ' + o.machine + moved };
  }
  if (!o.resume) stop('HE-WEEK-002', 'shard ' + o.shard + ' already started here (' + o.manifestFile + '); continue it with --resume');
  for (const key of o.weekRuns) {
    if ((m.week_run_machines !== undefined || (m.week_runs?.length ?? 0) > 0) && !(key in priorMachines)) {
      stop('HE-WEEK-002', key + ' is not in shard ' + o.shard + ' manifest ' + o.manifestFile + '; a resume only continues week-runs recorded in this shard manifest');
    }
    const owner = priorMachines[key] ?? m.machine;
    if (owner !== o.machine) stop('HE-WEEK-002', 'the shard started on commit ' + m.commit + ' (machine ' + owner + '), not this commit ' + o.commit + ' (machine ' + o.machine + '); a week-run never moves');
  }
  if (o.weekRuns.length === 0 && m.machine !== o.machine) stop('HE-WEEK-002', 'the shard started on commit ' + m.commit + ' (machine ' + m.machine + '), not this commit ' + o.commit + ' (machine ' + o.machine + '); a week-run never moves');
  return { action: 'resume', manifest: m, message: 'resume: loaded commit ' + o.commit + ' on machine ' + o.machine };
}

export function parseWeekArgs(argv: string[]): Args {
  const flag = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] ?? stop('HE-WEEK-001', n + ' needs a value') : null);
  const need = (n: string) => flag(n) ?? stop('HE-WEEK-001', 'run needs ' + n);
  const a: Args = { prereg: need('--prereg'), shard: need('--shard'), root: resolve(need('--root')), fake: argv.includes('--fake-upstream'), uncounted: flag('--uncounted'), resume: argv.includes('--resume'),
    inject: flag('--inject-infra-error'), gstackBundle: flag('--gstack-bundle'), allowUnpinnedGstack: argv.includes('--allow-unpinned-gstack-bundle'), gbrainBundle: flag('--gbrain-bundle'), allowUnpinnedGbrain: argv.includes('--allow-unpinned-gbrain-bundle'), backupDir: flag('--backup-dir'), portBase: Number(flag('--port-base') ?? 8790),
    venv: resolve(flag('--harbor-venv') ?? process.env.FRONTIER_HARBOR_VENV ?? join(homedir(), '.frontier-harbor/venv')), cache: flag('--cache') ? resolve(flag('--cache')!) : null,
    phase: flag('--phase') as Args['phase'], go: flag('--go'), halt: flag('--halt-file') };
  if (a.phase !== null && a.phase !== 'look' && a.phase !== 'rest') stop('HE-WEEK-001', '--phase is look or rest');
  if ((a.phase === 'rest') !== (a.go !== null)) stop('HE-WEEK-001', '--go goes with --phase rest, and --phase rest needs --go');
  if (a.fake && !a.uncounted) stop('HE-WEEK-001', '--fake-upstream is for an --uncounted check only');
  if (a.inject && !a.uncounted) stop('HE-WEEK-001', '--inject-infra-error is for an --uncounted check only');
  if (a.allowUnpinnedGstack && !a.uncounted) stop('HE-WEEK-001', '--allow-unpinned-gstack-bundle is for an --uncounted check only');
  if (a.allowUnpinnedGbrain && !a.uncounted) stop('HE-WEEK-001', '--allow-unpinned-gbrain-bundle is for an --uncounted check only');
  if (!Number.isInteger(a.portBase) || a.portBase < 1024) stop('HE-WEEK-001', '--port-base must be a port number');
  return a;
}

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  if (cmd !== 'run') stop('HE-WEEK-001', 'usage: week.ts run --prereg <prereg.json> --shard <name> --root <dir> [...] (header of week.ts)');
  const a = parseWeekArgs(rest);
  const plan = loadWeekPlan(a.prereg, a.cache);
  if (plan.prereg.all_in_stop_usd !== undefined && !a.uncounted && a.phase === null) stop('HE-WEEK-001', 'this plan has a half-way look: run --phase look, then --phase rest with the go file');
  if (plan.prereg.all_in_stop_usd !== undefined && !a.uncounted && a.halt === null) stop('HE-WEEK-001', 'a counted shard of a plan with an all-in stop needs --halt-file, where the controller writes the stop');
  const go = a.go ? (() => { try { return checkGo(plan, JSON.parse(readFileSync(a.go!, 'utf8'))); } catch (e) { return stop('HE-WEEK-012', (e as Error).message); } })() : null;
  const half = new Set(plan.halfWay);
  const wrs = shardWeekRuns(plan, a.shard).filter((r) => a.phase === null || (a.phase === 'look') === half.has(r.key));
  if (a.inject && !wrs.some((r) => a.inject!.startsWith(r.key + ':'))) stop('HE-WEEK-001', '--inject-infra-error ' + a.inject + ' names no week-run of this shard');
  const dir = join(a.root, plan.prereg.run_id, 'shards', a.shard);
  mkdirSync(dir, { recursive: true });
  const commit = sh(['git', '-C', REPO, 'rev-parse', 'HEAD']).out.trim();
  const dirty = sh(['git', '-C', REPO, 'status', '--porcelain']).out.trim() !== '';
  if (dirty && !a.uncounted) stop('HE-WEEK-001', 'a counted run needs a clean checkout at its preregistration commit');
  const machine = existsSync('/etc/machine-id') ? readFileSync('/etc/machine-id', 'utf8').trim() : 'unknown';
  const manifestFile = join(dir, 'manifest.json');
  const pin = loadWeekPin(plan.prereg.pin);
  const c: Ctx = { a, plan, pin, dir, log: join(dir, 'run.log'), commit, machine, gw: '', images: {}, tarballs: {}, fakeUrl: null, canary: null };
  const runRoot = join(a.root, plan.prereg.run_id);
  const preregSha = sha256(readFileSync(plan.file));
  // Validate manifest compatibility (commit/machine/resume/go) dry-run first so invalid launches never probe APIs,
  // and failed preflight gates never leave a newly written manifest.json blocking a retry.
  reconcileShardManifest({
    manifestFile, runRoot, runId: plan.prereg.run_id, shard: a.shard, preregFile: plan.file,
    preregSha, commit, dirty, machine, uncounted: a.uncounted, fake: a.fake,
    phase: a.phase, resume: a.resume, weekRuns: wrs.map((r) => r.key), go, dryRun: true,
  });
  const preSpent = plan.prereg.run_spend_stop_usd !== undefined
    ? effectiveRunSpend(runRoot, { phase: a.phase, halfWay: half, go, runSpendStopUsd: plan.prereg.run_spend_stop_usd, runId: plan.prereg.run_id })
    : 0;
  const haltHit = Boolean(a.halt && existsSync(a.halt));
  const spendStopped = plan.prereg.run_spend_stop_usd !== undefined && preSpent >= plan.prereg.run_spend_stop_usd;
  const activeWrs = haltHit || spendStopped
    ? []
    : wrs.filter((wr) => !(go && go.decisions[wr.cell.model] === 'stop') && weekRunNeedsWork(runRoot, wr, plan));
  {
    const { enforcePreLaunchGates } = await import('../../runner/preflight/gates.ts');
    const { RunnerError } = await import('../../runner/errors.ts');
    const skipApiReason = a.fake
      ? 'fake_upstream' as const
      : (haltHit || spendStopped)
        ? 'spend_stopped' as const
        : activeWrs.length === 0
          ? 'no_pending_trials' as const
          : undefined;
    let shardModels: string[] = [];
    if (!skipApiReason) {
      const pyModels = 'import json,sys; sys.path.insert(0, sys.argv[1]); import frontier_settings as f, week_arms as w; out=set();\nfor h,m,arm in json.loads(sys.argv[2]): out.update(f.slot_models(h, m)); out.update(w.slot_extra_models(arm))\nprint(",".join(sorted(out)))';
      const slotRes = sh(['python3', '-c', pyModels, HERE, JSON.stringify(activeWrs.map((r) => [r.cell.harness, r.cell.model, r.cell.arm]))]);
      if (slotRes.code !== 0) {
        stop('HE-EVAL-002', 'could not resolve shard slot models via frontier_settings/week_arms: ' + (slotRes.out.trim() || 'exit ' + slotRes.code));
      }
      const extraSlotModels = slotRes.out.trim().split(',').map((s) => s.trim()).filter(Boolean);
      shardModels = [...new Set([...activeWrs.map((r) => r.cell.model), ...extraSlotModels])];
    }
    try {
      await enforcePreLaunchGates({
        models: shardModels,
        skipApiReason,
        allowMockBaseUrls: false,
        allowEnvMockBaseUrls: false,
        selftestOutPath: join(dir, 'preflight-selftest.json'),
        apiOutPath: join(dir, 'preflight-api.json'),
        ledgerPath: join(dir, 'preflight-api-ledger.sqlite'),
        initialHeadroomUsd: 0.25,
        log: (line) => say(c, line),
      });
    } catch (e) {
      if (e instanceof RunnerError) stop(e.code, e.message.replace(/^HE-[A-Z0-9-]+\s+/, ''));
      throw e;
    }
  }
  const rec = reconcileShardManifest({
    manifestFile, runRoot, runId: plan.prereg.run_id, shard: a.shard, preregFile: plan.file,
    preregSha, commit, dirty, machine, uncounted: a.uncounted, fake: a.fake,
    phase: a.phase, resume: a.resume, weekRuns: wrs.map((r) => r.key), go,
  });
  say(c, rec.message);
  if (!existsSync(join(a.venv, 'bin', 'harbor'))) stop('HE-WEEK-001', 'no Harbor at ' + a.venv + '/bin/harbor (install it as vm-run.sh does, from the pinned wheel)');
  c.gw = sh(['docker', 'network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}']).out.trim();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(c.gw)) stop('HE-WEEK-009', 'could not read the docker bridge gateway');
  checkBundles(c);
  for (const w of new Set(wrs.map((r) => r.window))) buildImages(c, plan.windows[w]!);
  for (const w of new Set(wrs.filter((r) => r.cell.harness === 'qm').map((r) => r.window))) buildQm(c, plan.windows[w]!);
  if (a.fake) startFake(c);
  for (const wr of wrs) {
    if (shuttingDown) break;
    if (a.halt && existsSync(a.halt)) { say(c, wr.key + ': halt file ' + a.halt + ' found; the shard starts no more week-runs'); break; }
    if (go && go.decisions[wr.cell.model] === 'stop') { say(c, wr.key + ': not started, the half-way look stopped ' + wr.cell.model + ' for a clear win'); continue; }
    const stopAt = plan.prereg.run_spend_stop_usd;
    const spent = stopAt === undefined ? 0 : effectiveRunSpend(runRoot, { phase: a.phase, halfWay: half, go, runSpendStopUsd: stopAt, runId: plan.prereg.run_id });
    if (stopAt !== undefined && spent >= stopAt) { say(c, wr.key + ': HE-WEEK-009 run spend stop, not started (the run spent $' + spent.toFixed(2) + ' of $' + stopAt + ')'); continue; }
    say(c, wr.key + ': start');
    await weekRun(c, wr);
  }
  const all = (existsSync(join(dir, 'trials.jsonl')) ? readFileSync(join(dir, 'trials.jsonl'), 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l) as WeekTicketTrial);
  const by = (s: string) => all.filter((t) => t.status === s).length;
  say(c, 'done: phase=' + (a.phase ?? 'all') + ' ' + all.length + ' record(s): ' + by('scored') + ' scored, ' + by('infra_error') + ' infra errors, ' + by('model_error') + ' model errors, ' + by('harness_error') + ' harness errors, ' + by('incomplete') + ' incomplete');
}

if (import.meta.main) {
  const shutdownAll = async () => {
    await shutdownProcessGroups(children);
    if (activeContainerMounts.size) {
      stopJobContainers([...activeContainerMounts]);
      activeContainerMounts.clear();
    }
  };
  const signals: Array<'SIGTERM' | 'SIGINT' | 'SIGHUP'> = process.stdin.isTTY ? ['SIGTERM', 'SIGINT', 'SIGHUP'] : ['SIGTERM', 'SIGINT'];
  for (const sig of signals) {
    process.on(sig, () => {
      const code = sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143;
      if (shuttingDown) { forceKillChildren(); process.exit(code); }
      shuttingDown = true;
      void shutdownAll().finally(() => process.exit(code));
    });
  }
  main(process.argv.slice(2)).then(
    async () => { if (shuttingDown) return; shuttingDown = true; await shutdownAll(); process.exit(0); },
    async (e) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.error(e instanceof WeekStop ? e.message : (e as Error).stack ?? String(e));
      await shutdownAll();
      process.exit(e instanceof WeekStop ? 3 : 1);
    },
  );
}
