/**
 * harness-evals runner: plan, dry-run, preflight and run for a preregistered run.
 *
 * A run is described by a preregistration JSON (docs/benchmarks/<run>/prereg.json)
 * naming its cells; `plan` expands it into a manifest with one preallocated trial
 * id per (cell, task, repetition), prices the cost ceiling from the pinned price
 * table, and writes results/<run-id>/manifest.json. `dry-run` prints the same
 * without writing. Neither spends. `run` dispatches the manifest's trials
 * (runner/trial/run.ts): one metering proxy per run, one world and one harness
 * per trial, and trials.jsonl as the evaluator-owned record.
 *
 *   bun runner/run.ts plan    --prereg <file> [--out results/<run-id>]
 *   bun runner/run.ts dry-run --prereg <file>
 *   bun runner/run.ts plan|dry-run --replication-of <run id> --cells <id,id> --reps <n> --run-id <new id> [--out <dir>]
 *   bun runner/run.ts preflight --manifest results/<run-id>/manifest.json [--gbrain-image <tag>] [--image <tag>] [--ledger <file>] [--cells a,b]
 *   bun runner/run.ts run --manifest results/<run-id>/manifest.json [--harness-mode docker|process|scripted]
 *       [--adapter <script>] [--image <tag>] [--gbrain-image <tag>] [--resume] [--no-lease-grow] [--stop-on-cap] [--charge-refusals] [--cells a,b] [--ledger <file>]
 *       [--lease-usd <n>] [--new-lease] [--max-output-tokens <n>] [--preamble <file>] [--ready-timeout-s <n>]
 *       [--turn-grace-s <n>] [--harness-env K=V ...] [--capture-upstream anthropic|openai|google=<url> ...] [--capture-dns <ip>]
 *       [--cursor-offline] [--task-half 1|2]
 *   bun runner/run.ts check-sections --manifest results/<run-id>/manifest.json
 *   bun runner/run.ts leak-preflight --manifest results/<run-id>/manifest.json [--cells a,b] [--gbrain-image <tag>]
 *
 * leak-preflight (internal-task) is a resumed shard's keyless leak preflight: scripts/run-shard.sh --resume skips preflight, whose
 * lease is closed, but the resumed VM's gbrain image has a new id, so the live-ingestion cells' leak preflight runs again on it,
 * with no lease, whenever a record is missing or names another image id. The earlier records are kept beside the new ones.
 *
 * check-sections (internal-task) is the one-trial smoke's check for cells with log_sections: every forwarded chat line of those
 * cells' trials in the run's proxy-usage.ndjson carries sections and the cache-write fields, else exit 2 (HE-PROXY-005). A manifest with no such
 * cell passes and says so.
 *
 * plan and dry-run refuse a run with held-out cells unless its opening is in the set's openings ledger and within
 * budget (HE-HELDOUT-001 to 004, runner/heldout/openings.ts); a run's own row passes every time while it is opened or its
 * set is open, so shard planning and resume of the same run id are unchanged.
 *
 * Replication (internal-task, runner/heldout/replication.ts): --replication-of plans named cells of a registered run (held-out
 * or dev) again from its registered prereg.json, under a new run id and --reps repetitions, and records replication_of in the
 * manifest. It is no opening and writes no ledger row, so it is accepted only when every held-out set the cells run is
 * public: out of sealed custody, spent or retired, plaintext in the tree, and sharing no digest with a live sealed set
 * (HE-REPL-001 to 003). preflight and run do not re-check held-out openings, so they take such a manifest as any other.
 *
 * Sealed custody (docs/sealed-custody.md): a held-out cell of a sealed set (its MANIFEST.json says
 * "custody": "sealed") needs --sealed-root <dir> and --opening-receipt <file> on plan, dry-run, preflight and run
 * (HE-SEALED-001 to 005). The root is the custodian's decrypted bundle outside every checkout (scripts/sealed/open.ts);
 * its task tree feeds the sealed cells' tasks, its world/world.json the trial world, the grader and the preflight probe,
 * and plan copies the receipt into the manifest so preflight and run refuse any other. Trial task paths of sealed cells
 * are stored relative to the root, so the manifest is the same on every machine. A sealed run's gbrain cells default to
 * the image harness-eval/gbrain:sealed-<run_id> (what build-gbrain-image.sh --sealed-root tags) and need it built from the
 * root. run refuses --harness-mode process for every non-scripted cell of a sealed run before it opens the root
 * (HE-SEALED-001): the harness would run as the runner's user and could read the root, whichever cell it serves. A run with no sealed cell ignores both flags and says
 * so, and preflight and run refuse it a gbrain image built from a sealed root (HE-SEALED-005: image.json says sealed or
 * records a held-out corpus digest); plaintext sets and every existing run are otherwise unchanged.
 *
 * Capture mode (runner/trial/capture.ts): --capture-upstream points the metering proxy at a fake model server and
 * gives it dummy provider keys; --capture-dns sets the in-container harness's resolver. Only a run id starting with
 * "anatomy-capture-" may use them (HE-RUN-002): capture runs are never counted runs.
 *
 * Cursor cells (harness cursor, runner/trial/cursor.ts) run on Cursor's backend with CURSOR_API_KEY and no metering proxy.
 * main moves CURSOR_API_KEY out of this process's environment before anything else, so no child process inherits it;
 * run hands it to the Cursor containers alone, and refuses Cursor cells without it (HE-CURSOR-002) unless
 * --cursor-offline, the keyless rehearsal, stands a canary in for it and admits no egress host. preflight only reports
 * whether it is set.
 *
 * Every error prints one line starting with its HE- code (docs/errors.md) and
 * exits non-zero. Exit 3 is the budget stop (HE-BUDGET-001).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { MEMORY_MODES, type GbrainCellConfig, type HarnessMode, type MemoryMode } from './contracts.ts';
import { RunnerError } from './errors.ts';
import { canonicalLookup, priceOnDate } from './pricing/model-pricing.ts';
import { lookupEmbeddingPrice } from './pricing/embedding-pricing.ts';
import { loadTask, taskHasTimers, taskTurnCount, timerTurnsCertified } from './trial/task.ts';
import { notesSeedDir } from '../world/services/notes.ts';
import { DEFAULT_GBRAIN_IMAGE, SOURCE_PROBE_QUERIES } from './trial/gbrain.ts';
import { DEFAULT_WORLD_PATH } from './trial/world.ts';
import { CLIENT_ID_ENV, CLIENT_SECRET_ENV, MEMORY_PROVIDER_CONFIG_NAME, isQmMemoryProvider, providerConfig, memoryProviderWiring } from '../harnesses/qm/memory-provider.ts';
import { checkPlan, type HeldoutBlock } from './heldout/openings.ts';
import { planReplication, type ReplicationOf } from './heldout/replication.ts';
import { corpusDigest, openingDiff, publicImageProblem, readJsonFile, readReceipt, receiptKind, receiptProblems, sealedImageProblem, sealedImageTag, sha256 as sha256Of, verifySealedRoot, type OpeningReceipt } from './heldout/sealed.ts';
import { insideGitTree } from '../scripts/sealed/custody.ts';
import { heldoutSet, isSealed, readManifest } from '../scripts/seal-heldout.ts';
import { sealedGuard } from './heldout/guard.ts';
import { seededRandom } from './stats/paired.ts';
import { GOLDEN_WIRES, type AblationSpec, loadBinding, wireOfModel } from './proxy/ablate.ts';
import { setNames as zeroSetNames } from '../harnesses/harness-zero/zero.ts';
import { checkCursorCell, isCursorCell, offlineCanary, requireCursorCells, takeCursorKey } from './trial/cursor.ts';
import { SET_T_DIR, SET_T_SLICE, setTTaskIds, skillArmImage } from './trial/set-t.ts';
import { REQUEST_HALVES, SKILL_REQUESTS_SLICE, privateSetProblem, requestSetIds } from './trial/skill-requests.ts';
import { INSTALL_SLICE, INSTALL_TASK, checkInstallCell, type ConnectCellConfig, type InstallCellConfig } from './trial/install-cell.ts';
import { NATIVE_MEMORY_PATHS } from './trial/harness-memory.ts';
import { checkReturnCell, type ReturnGbrainCell, type ReturnGstackCell } from './trial/return-task.ts';
import { brainHostImage, checkFirstWowCell, imageFor as firstWowImage, otherHarness, secondImageFor, type FirstWowCellConfig } from './trial/first-wow-cell.ts';

export { RunnerError };

// The install ladder: the gbrain cell fields, their allowed values and defaults (runner/contracts.ts GbrainCellConfig).
export const GBRAIN_SURFACES = ['starter', 'verbs'] as const;
export const GBRAIN_INSTALLS = ['mcp', 'gbrain-docs', 'gbrain-installer'] as const;
export const GBRAIN_EMBEDDINGS = ['off', 'openai:text-embedding-3-small'] as const;
/** Harnesses the install bundle has a gbrain-docs view for (gbrain/pin.json "install"); gbrain documents no such install for the others. */
export const GBRAIN_DOCS_HARNESSES = ['openclaw', 'hermes', '_fake'] as const;
/** Harnesses the bundle has a gbrain-installer view for: the docs harnesses, and Claude Code and Codex, where gbrain setup writes the
 *  block and the per-turn UserPromptSubmit hook (gbrain#7989). */
export const GBRAIN_INSTALLER_HARNESSES = [...GBRAIN_DOCS_HARNESSES, 'claude-code', 'codex'] as const;
/** The planning allowance for a cell with embeddings on: query embeddings per trial and tokens per query, priced from
 *  runner/pricing/embedding-pricing.ts (a search's query is a sentence; gbrain caches the embedding per distinct query). */
export const EMBEDDING_ALLOWANCE = { calls_per_trial: 50, tokens_per_call: 100 } as const;

export interface ResolvedGbrain {
  surface: (typeof GBRAIN_SURFACES)[number];
  install: (typeof GBRAIN_INSTALLS)[number];
  embeddings: (typeof GBRAIN_EMBEDDINGS)[number];
  brain: 'bot-visible' | 'company' | 'member';
  scope: 'none' | 'member' | 'sources' | 'member-sources' | 'open';
  /** Live ingestion of the scenario's messages into the member brain. */
  ingest: 'off' | 'live';
  /** internal-task: present only on a cell of the access-ruled member brain. */
  access?: 'rules';
  /** internal-task: present only on a cell that sends shared-channel remembers to the channel's source. */
  channel_remember?: 'conversation';
  /** internal-task: present only on a cell whose brain is labelled as serving several people. */
  serves?: 'several';
  /** internal-task: present only on a cell of the reader-labelled bot-visible brain. */
  labels?: 'readers';
  /** internal-task: present only on a cell with gbrain's own model route, with the extraction model it expects. */
  llm?: 'proxy';
  extraction_model?: string;
  extraction_pin?: true;
  llm_models?: string[];
}

/** The cell's gbrain configuration with every default filled in; the cell itself is not changed. */
export function resolveGbrain(c: GbrainCellConfig): ResolvedGbrain {
  return { surface: c.surface, install: c.install ?? 'mcp', embeddings: c.embeddings ?? 'off', brain: c.brain ?? 'bot-visible', scope: c.scope ?? 'none', ingest: c.ingest ?? 'off', ...(c.access ? { access: c.access } : {}), ...(c.channel_remember === 'conversation' ? { channel_remember: 'conversation' as const } : {}), ...(c.serves ? { serves: c.serves } : {}), ...(c.labels ? { labels: c.labels } : {}),
    ...(c.llm === 'proxy' ? { llm: 'proxy' as const, extraction_model: c.extraction_model, ...(c.extraction_pin ? { extraction_pin: true as const } : {}), ...(c.llm_models?.length ? { llm_models: c.llm_models } : {}) } : {}) };
}

/** preflight's keyword probes: one per distinct (surface, brain, split) of the keyword-only gbrain cells, each served on the
 *  split its cells' trials serve, since a split's brain can list a different tool count (an owner-identity sealed image's
 *  dev brains come from the public world with no owner, its held-out brain names the bank's owner). */
export function keywordProbes(cells: Cell[]): Array<{ label: string; surface: ResolvedGbrain['surface']; split: Cell['split']; cells: Cell[] }> {
  const probes = new Map<string, { label: string; surface: ResolvedGbrain['surface']; split: Cell['split']; cells: Cell[] }>();
  for (const c of cells) {
    const g = resolveGbrain(c.gbrain!);
    if (g.embeddings !== 'off') continue;
    const label = `${g.surface}/${g.brain}/${c.split}`;
    const probe = probes.get(label) ?? { label, surface: g.surface, split: c.split, cells: [] };
    probe.cells.push(c);
    probes.set(label, probe);
  }
  return [...probes.values()];
}

/** internal-task: the models gbrain's own route may call for a cell, the extraction model first; empty without llm "proxy". */
export function gbrainLlmModels(g: Pick<ResolvedGbrain, 'llm' | 'extraction_model' | 'llm_models'> | null | undefined): string[] {
  return g?.llm === 'proxy' && g.extraction_model ? [...new Set([g.extraction_model, ...(g.llm_models ?? [])])] : [];
}

/** internal-task: the leak preflight's arms for these cells, one key scope|split[|conversation] per live-ingestion member-brain cell
 *  under scope open or member-sources, sorted. preflight runs them, leak-preflight reruns them on a resume, run checks them. */
export function leakArmKeys(cells: Cell[]): string[] {
  return [...new Set(cells.filter((c) => c.gbrain?.brain === 'member' && c.gbrain.ingest === 'live' && (c.gbrain.scope === 'open' || c.gbrain.scope === 'member-sources')).map((c) => `${c.gbrain!.scope}|${c.split}${c.gbrain!.channel_remember === 'conversation' ? '|conversation' : ''}`))].sort();
}

/** internal-task: every live-ingestion open or rules cell (scope "member-sources") must start the sidecar the leak preflight checked
 *  (runner/trial/gbrain-leak-preflight.ts LEAK_PREFLIGHT_SIDECAR), with channel remembers under the member token or, since
 *  always-on-week Amendment 1, under the conversation's token (the preflight then runs under that channel remember), or the
 *  preflight record would not describe it. The open and rules arms of one split must also start the same sidecar apart from the
 *  scope, with the same harness install route: the same brain, ingestion, access, surface, embeddings, channel remember and install,
 *  so the only difference between the arms is the token the tap presents. The HE-GBRAIN-021 message body when a cell breaks either
 *  rule, else null. */
export async function leakCellLayoutProblem(cells: Cell[]): Promise<string | null> {
  const { sidecarLayout } = await import('./trial/gbrain.ts');
  const { LEAK_PREFLIGHT_SIDECAR } = await import('./trial/gbrain-leak-preflight.ts');
  const live = cells.filter((c) => c.gbrain?.brain === 'member' && c.gbrain.ingest === 'live' && (c.gbrain.scope === 'open' || c.gbrain.scope === 'member-sources'));
  const shape = (c: Cell) => { const g = resolveGbrain(c.gbrain!); return { ...sidecarLayout({ split: c.split, ...g }), channel_remember: g.channel_remember ?? 'member', install: g.install }; };
  for (const split of [...new Set(live.map((c) => c.split))]) {
    const here = live.filter((c) => c.split === split);
    if (!here.some((c) => c.gbrain!.scope === 'open') || !here.some((c) => c.gbrain!.scope === 'member-sources')) continue;
    const layouts = here.map((c) => ({ c, layout: JSON.stringify(shape(c)) }));
    if (new Set(layouts.map((l) => l.layout)).size > 1) return `the open and member-sources cells of split ${split} would start different gbrain sidecars (${layouts.map((l) => `${l.c.id} (scope ${l.c.gbrain!.scope}): ${l.layout}`).join('; ')}); the arms may differ only in the token the tap presents; fix: give the cells the same gbrain brain, ingest, surface, install and embeddings; no trial ran, no side effects, rerun the preflight`;
  }
  for (const c of live) {
    const { install: _install, ...cell } = shape(c);
    const checked = { ...sidecarLayout({ split: c.split, ...LEAK_PREFLIGHT_SIDECAR }), channel_remember: cell.channel_remember === 'conversation' ? 'conversation' : 'member' };
    if (JSON.stringify(cell) !== JSON.stringify(checked)) return `cell ${c.id} (scope ${c.gbrain!.scope}) would start gbrain sidecar ${JSON.stringify(cell)}, but the leak preflight checks only ${JSON.stringify(checked)}, so its record would not describe this cell; fix: give the cell the starter surface, embeddings off, no access mode and the member or conversation channel remember, or extend the leak preflight to that layout first; no trial ran, no side effects, rerun the preflight`;
  }
  return null;
}

/** What plan prints for a gbrain cell: <surface>/<install>/<embeddings>. */
export function gbrainLabel(c: GbrainCellConfig): string {
  const r = resolveGbrain(c);
  return `${r.surface}/${r.install}/${r.embeddings}`;
}

/** The per-trial planning allowance for the sidecar's query embeddings, in USD; 0 with embeddings off. */
export function embeddingAllowanceUsd(c: GbrainCellConfig | undefined): number {
  const model = c?.embeddings ?? 'off';
  if (model === 'off') return 0;
  const price = lookupEmbeddingPrice(model);
  if (price.kind !== 'known') throw new RunnerError('HE-PIN-002', `embedding model ${model} has no price in runner/pricing/embedding-pricing.ts`);
  return (EMBEDDING_ALLOWANCE.calls_per_trial * EMBEDDING_ALLOWANCE.tokens_per_call * price.pricePerMTok) / 1e6;
}

export interface Cell {
  id: string;
  /** harnesses/<name>; "scripted" for an oracle or mutation cell. */
  harness: string;
  /** provider:model, priced through runner/pricing; "none" for a scripted cell. */
  model: string;
  /** skill-tasks: set T of the skill-resolver eval (runner/trial/set-t.ts), single-shot like hello and smoke. skill-requests:
   *  its Phase B, one request row per trial (runner/trial/skill-requests.ts), single-shot too. */
  slice: 'multiuser' | 'work' | 'continuity' | 'coding-calibration' | 'hello' | 'smoke' | 'skill-tasks' | 'skill-requests' | 'gbrain-install' | 'gbrain-first-wow';
  split: 'dev' | 'heldout';
  /** Harness-specific configuration name, handed to the adapter as HE_HARNESS_CONFIG. QM accepts pi (the
   *  default), pi-probe, pi-strict, pi-command-deny, pi-memory-provider (gbrain as QM's per-turn memory provider,
   *  no gbrain MCP server; harnesses/qm/memory-provider.ts) and pi-memory-off (QM's own memory recall and capture off
   *  through its shipped settings; harnesses/qm/memory-off.ts) (harnesses/qm/pin.json configs). OpenClaw and
   *  Hermes accept default and the instruction routes route-tool, route-system (Hermes only), route-startup, route-hook and
   *  route-skill (harnesses/routes/README.md). Claude Code and Codex accept default and official-minimal (prompt archaeology:
   *  the harness's own system prompt or base instructions replaced by harnesses/ablation/official-minimal.txt, through the
   *  adapter; a config value, not a layer of the ablation field). Harness Zero accepts its set names (internal-task,
   *  harnesses/harness-zero/README.md; HE-ZERO-001 otherwise). The other harnesses ignore it. internal-task (H10): on the four route
   *  harnesses a config that parses as [<driver>+]<route>[@<slot_id>] (runner/contracts.ts parseRouteConfig) makes a route cell,
   *  whose proxy slot counts route copies (runner/trial/routes.ts) and whose slot bundle preflight checks. */
  config?: string;
  repetitions: number;
  /** Planning ceiling, tokens in and out, used only to price the cap: per trial for single-shot slices,
   *  per turn for multiuser (a trial is priced as turns x ceiling). */
  ceiling: { input_tokens: number; output_tokens: number };
  /** Explicit task ids; default tasks.<slice> from the preregistration, else every task under tasks/multiuser/<split>/. */
  tasks?: string[];
  /** How the harness runs; default docker. */
  harness_mode?: HarnessMode;
  /** Scripted cells: play every task's oracle.json, or every mutations/<predicate>.json. */
  script?: 'oracle' | 'mutations';
  /** Process mode: the adapter script. */
  adapter?: string;
  /** gbrain arm: a gbrain sidecar per trial, registered with the harness as a second MCP server (docs/gbrain-arm.md). */
  gbrain?: GbrainCellConfig;
  /** Alternative preamble for this cell, a path relative to the repository root; default tasks/multiuser/_shared/preamble.md (or --preamble). */
  preamble?: string;
  /** owner-identity (internal-task): the owner card, a path relative to the repository root (tasks/multiuser/<set>/world/owner-card.md);
   *  on a held-out cell always "world/owner-card.md", the bank's own card, relative to the sealed root (HELDOUT_OWNER_CARD).
   *  The runner hands it to the adapter as HE_OWNER_CARD_B64 and the adapter appends it where the harness reads standing
   *  context, after anything the gbrain installer wrote there: Claude Code's CLAUDE.md, Codex's AGENTS.md, OpenClaw's workspace
   *  AGENTS.md, Hermes's user profile (memories/USER.md) and QM's org SOUL (OWNER_CARD_HARNESSES; docs/owner-identity.md). */
  owner_card?: string;
  /** internal-task arm N (owner-identity, no gbrain): true gives the bot a notes store through world-MCP's notes tools (notes_list,
   *  notes_read, notes_write), one <person id>.md file per person, seeded from the set's people pages
   *  (tasks/multiuser/<set>/corpus/<split>/people, the pages the gbrain arms import). The runner dumps it into
   *  <trial dir>/owner-identity/store.json after the trial. Multi-user cells without gbrain only. */
  notes?: boolean;
  /** internal-task, multi-user cells only: run only the tasks whose task.toml family is one of these (owner_identity_I,
   *  owner_identity_L, owner_identity_C), so a held-out cell whose task names are sealed can still take part of its set. */
  families?: string[];
  /** Multi-user task set: "v0.1" (the default, tasks/multiuser/<split>/) or the name of a tree under tasks/multiuser/, such as "v0.2" (tasks/multiuser/v0.2/<split>/). */
  task_set?: string;
  /** How the adapter keys the harness session: "conversation" (the default, one session per DM or channel) or "turn" (a fresh session per turn, the memoryless contrast; HE_SESSION_SCOPE in the adapter). */
  session_scope?: 'conversation' | 'turn';
  /** Models the harness is documented to call beside the cell's model for its own housekeeping (QM's and OpenClaw's one
   *  claude-haiku-5-5 request per turn, harnesses/qm/README.md), as provider:model. They are forwarded when the run's
   *  allowlist admits them, priced into the trial and shown in usage.by_model, and HE-MODEL-001 does not count them as
   *  foreign (docs/errors.md). Preregistered per cell; a cell without the field treats every other model as foreign. */
  utility_models?: string[];
  /** "internal" runs the harness container (and a gbrain sidecar) on the run's internal docker network: no DNS and
   *  no route off the machine, the metering proxy, the world and the gbrain tap on that network's gateway, still reached as
   *  host.docker.internal (docs/adapters.md, "Network"). Absent, the default docker bridge, as before. internal-task: "install"
   *  (gbrain-install cells only) is the internal network plus the run's open-egress proxy, which admits every host but the
   *  pinned blocklist (direct provider hosts and gbrain.io) and logs every connection (runner/trial/egress.ts). */
  network?: 'internal' | 'install';
  /** Prompt archaeology: the metering proxy cuts these layers of the harness's built-in prompt out of every request,
   *  by the layer map (harnesses/ablation/<harness>.<wire>.layers.json, path from the repository root) whose sha256 the
   *  preregistration names (runner/proxy/ablate.ts). An empty layer list is the full cell: filter on, nothing removed. */
  ablation?: AblationSpec;
  /** internal-task: start the run's metering proxy with --log-sections, so every forwarded chat line carries the request's sections
   *  and the tools the response called (runner/proxy/sections.ts). One proxy serves an invocation, so its cells must agree
   *  (HE-PROXY-005). Absent or false, the usage lines carry only the billing-class fields every line has. */
  log_sections?: boolean;
  /** internal-task, skill-tasks cells only: the skill-loading arm's name (native, resolver-on, no-catalog, ...), defined by the arm
   *  configs. The runner does not interpret it: it reaches the adapter as HE_SKILL_ARM and the trial record as set_t.arm. */
  skill_arm?: string;
  /** internal-task, skill-arm cells only: the catalog size the cell runs at (skills-at-scale's 100, 351, 700 or 1,500 rung). The
   *  runner does not interpret it; it reaches the manifest, where scripts/skills-at-scale/analyze.ts reads each cell's rung. */
  rung?: number;
  /** internal-task Phase B, skill-requests cells only. requests: the set file (JSON lines {id, request} or {id, text, prev_user_text},
   *  each with an optional half); each row is a task named by its id. request_set: the set's name for the record (P, R).
   *  half: dev, test or all (the default) rows. catalog: the catalog's manifest.json (or a names file) got-skill.json counts
   *  opens against. private: the set must live outside the repository (HE-PREREG-007) and so must the run directory
   *  (HE-RUN-002). request_cap: refuse the harness's next request for the cell's model once this many were sent and record
   *  termination request_cap (opt-in; utility models do not count). */
  requests?: string;
  request_set?: string;
  half?: 'dev' | 'test' | 'all';
  catalog?: string;
  private?: boolean;
  request_cap?: number;
  /** internal-task, gbrain-install cells only: the arm, the release pin and the nonce seed (runner/trial/install-cell.ts). */
  install?: InstallCellConfig;
  /** In place of install: the product the agent is asked to connect to. */
  connect?: ConnectCellConfig;
  /** gbrain first-wow cells only: the arm and the gbrain build (runner/trial/first-wow-cell.ts). */
  first_wow?: FirstWowCellConfig;
  /** Return tasks only (docs/tasks.md "Return tasks", runner/trial/return.ts): what crosses between the sessions of a trial,
   *  none, notes, gbrain, gstack-triggered or gstack-installed (runner/trial/return-memory.ts crossingSet). A cell with it runs every task as a return task,
   *  on a multiuser slice with task_set naming a tree under tasks/repo/. */
  memory_mode?: MemoryMode;
  /** Week cells on [clock] timers tasks: "off" removes the harness's own memory (runner/trial/harness-memory.ts NATIVE_MEMORY_PATHS,
   *  Claude Code's auto memory or Codex's memories) at every restart_before, so a no-memory arm carries nothing across the restart. */
  native_memory?: 'off';
  /** Return tasks, memory_mode gbrain: the gbrain build the harness image must carry and the import's network (runner/trial/return-task.ts). */
  return_gbrain?: ReturnGbrainCell;
  /** Return tasks, the gstack memory modes: the rendered skills root and its gstack commit (runner/trial/return-task.ts). */
  return_gstack?: ReturnGstackCell;
}

const CELL_KEYS = new Set(['id', 'harness', 'model', 'slice', 'split', 'config', 'repetitions', 'ceiling', 'tasks', 'harness_mode', 'script', 'adapter', 'gbrain', 'preamble', 'task_set', 'session_scope', 'utility_models', 'network', 'ablation', 'log_sections', 'skill_arm', 'rung', 'requests', 'request_set', 'half', 'catalog', 'private', 'request_cap', 'install', 'connect', 'first_wow', 'owner_card', 'notes', 'families', 'memory_mode', 'return_gbrain', 'return_gstack', 'native_memory']);
export const DEFAULT_TASK_SET = 'v0.1';
/** A held-out cell's owner_card: the path of its bank's card inside the sealed root (scripts/sealed/open.ts writes the
 *  set's own world/owner-card.md there; runner/trial/run.ts resolves it against the root). */
export const HELDOUT_OWNER_CARD = 'world/owner-card.md';

/** The adapters that read HE_OWNER_CARD_B64 (Cell.owner_card). */
export const OWNER_CARD_HARNESSES = ['claude-code', 'codex', 'openclaw', 'hermes', 'qm'] as const;
/** The adapters refuse a larger card. */
export const OWNER_CARD_MAX_BYTES = 4000;

/** The cells whose harness pin has no `transport` entry (model_particle, model_openrouter), the declaration an adapter makes
 *  when it routes <proxy>/<slot>/particle or <proxy>/<slot>/openrouter as Chat Completions. Any other adapter falls back to
 *  its Anthropic config on that URL. */
function cellsWithoutTransport<C extends Pick<Cell, 'harness'>>(cells: C[], transport: 'model_particle' | 'model_openrouter', root: string): C[] {
  return cells.filter((c) => {
    try { return !(JSON.parse(readFileSync(join(root, 'harnesses', c.harness, 'pin.json'), 'utf8')) as Record<string, unknown>)[transport]; }
    catch { return true; }
  });
}
export const particleCellsWithoutRoute = <C extends Pick<Cell, 'harness'>>(cells: C[], root = '.'): C[] => cellsWithoutTransport(cells, 'model_particle', root);
export const openrouterCellsWithoutRoute = <C extends Pick<Cell, 'harness'>>(cells: C[], root = '.'): C[] => cellsWithoutTransport(cells, 'model_openrouter', root);

/** A cell that calls Particle needs PARTICLE_API_KEY in this shell for the metering proxy (HE-PROXY-001) and a harness
 *  whose pin declares a Particle transport (HE-PIN-003); a cell that calls OpenRouter needs OPENROUTER_API_KEY and a pin
 *  that declares model_openrouter (HE-PIN-005). preflight and run both check, because a resumed shard skips a preflight
 *  that already passed (scripts/run-shard.sh). */
function requireRoutedCells(cells: Array<Pick<Cell, 'id' | 'harness' | 'model' | 'utility_models'>>): void {
  const particle = cells.filter((c) => cellModels(c).some((id) => id.startsWith('particle:')));
  if (particle.length && !process.env.PARTICLE_API_KEY) throw new RunnerError('HE-PROXY-001', `cells ${particle.map((c) => c.id).join(', ')} call Particle and PARTICLE_API_KEY is not set in this shell; the metering proxy needs it to forward their calls (harness containers never see it)`);
  const noRoute = particleCellsWithoutRoute(particle);
  if (noRoute.length) throw new RunnerError('HE-PIN-003', `cells ${noRoute.map((c) => `${c.id} (${c.harness})`).join(', ')} call Particle, but their harness pin declares no Particle transport (model_particle in harnesses/<name>/pin.json); the proxy routes Particle as Chat Completions only, and an adapter without that branch sends Anthropic Messages to it; fix: run the cell on a harness whose adapter routes <proxy>/<slot>/particle`);
  const openrouter = cells.filter((c) => cellModels(c).some((id) => id.startsWith('openrouter:')));
  if (openrouter.length && !process.env.OPENROUTER_API_KEY) throw new RunnerError('HE-PROXY-001', `cells ${openrouter.map((c) => c.id).join(', ')} call OpenRouter and OPENROUTER_API_KEY is not set in this shell; the metering proxy needs it to forward their calls (harness containers never see it)`);
  const noOpenrouter = openrouterCellsWithoutRoute(openrouter);
  if (noOpenrouter.length) throw new RunnerError('HE-PIN-005', `cells ${noOpenrouter.map((c) => `${c.id} (${c.harness})`).join(', ')} call OpenRouter, but their harness pin declares no OpenRouter transport (model_openrouter in harnesses/<name>/pin.json); the proxy routes OpenRouter as Chat Completions only, and an adapter without that branch sends Anthropic Messages to it; fix: run the cell on a harness whose adapter routes <proxy>/<slot>/openrouter`);
}

/** The provider:model ids a cell's harness may call, its model and its utility_models: what the runner binds the
 *  trial's proxy slot to (POST /__proxy/bind models), so a request for another model on that slot is refused even when
 *  another cell of the run put it on the run-wide --allow-models. */
export const cellModels = (cell: Pick<Cell, 'model' | 'utility_models'>): string[] => [cell.model, ...(cell.utility_models ?? [])].filter((m) => m !== 'none');

/** internal-task Phase B: the skill-requests fields appear on skill-requests cells only, and such a cell names its set, the set's
 *  name and the catalog. A private cell's set must resolve outside the repository. Files are read when the run is planned. */
export function checkSkillRequestsCell(c: Cell, repoRoot = resolve(import.meta.dir, '..')): void {
  const bad = (msg: string): never => { throw new RunnerError('HE-PREREG-007', `cell ${c.id}: ${msg}`); };
  const fields = (['requests', 'request_set', 'half', 'catalog', 'private', 'request_cap'] as const).filter((k) => c[k] !== undefined);
  if (c.slice !== SKILL_REQUESTS_SLICE) { if (fields.length) bad(`${fields.join(', ')} belong to ${SKILL_REQUESTS_SLICE} cells only (slice ${c.slice})`); return; }
  if (typeof c.requests !== 'string' || !c.requests) bad('a skill-requests cell needs requests, the path of its request set (JSON lines)');
  if (typeof c.request_set !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(c.request_set)) bad(`request_set must name the set, such as "P" or "R" (got ${JSON.stringify(c.request_set)})`);
  if (typeof c.catalog !== 'string' || !c.catalog) bad('a skill-requests cell needs catalog, the manifest.json (or names file) got-skill.json counts opens against');
  if (c.half !== undefined && !(REQUEST_HALVES as readonly string[]).includes(c.half)) bad(`half must be one of ${REQUEST_HALVES.join(', ')} (got ${JSON.stringify(c.half)})`);
  if (c.private !== undefined && typeof c.private !== 'boolean') bad(`private must be true, false or absent (got ${JSON.stringify(c.private)})`);
  if (c.request_cap !== undefined && !(Number.isInteger(c.request_cap) && c.request_cap > 0 && c.request_cap <= 1000)) bad(`request_cap must be a whole number from 1 to 1000 (got ${JSON.stringify(c.request_cap)})`);
  if (c.harness_mode === 'scripted') bad('a skill-requests cell calls a model; a scripted cell calls none');
  if (c.gbrain !== undefined) bad('a skill-requests cell runs without gbrain (the Phase B arms are the skill arms)');
  if (c.split !== 'dev') bad('a skill-requests cell runs in the dev world (split "dev"); the request set halves are chosen with half');
  const problem = privateSetProblem(c, repoRoot);
  if (problem) bad(problem.replace(`cell ${c.id} `, ''));
}

/** The name printed for a cell's task set. */
export function taskSetName(cell: Pick<Cell, 'task_set'>): string {
  return cell.task_set ?? DEFAULT_TASK_SET;
}

/** The directory a cell's multi-user tasks live under: tasks/multiuser/<split>/ for v0.1, tasks/multiuser/<task_set>/<split>/ otherwise.
 *  A task set named by a directory tasks/repo/<task_set>/ under tasksRoot is a repo set, tasks/repo/<task_set>/<split>/
 *  (set names are unique across kinds; bun scripts/seal-heldout.ts --check refuses a name both kinds use). */
export function taskSetDir(cell: Pick<Cell, 'task_set' | 'split'>, tasksRoot = 'tasks'): string {
  const set = taskSetName(cell);
  if (set !== DEFAULT_TASK_SET && existsSync(join(tasksRoot, 'repo', set))) return join(tasksRoot, 'repo', set, cell.split);
  return set === DEFAULT_TASK_SET ? join(tasksRoot, 'multiuser', cell.split) : join(tasksRoot, 'multiuser', set, cell.split);
}

/** internal-task v0.4: a multi-user task set may carry its own world beside its split trees, tasks/multiuser/<task_set>/world/world.json
 *  (with world/facts.json and the dev brain pages corpus/dev/ beside it; the rehearsal set, tasks/multiuser/v0.4/rehearsal/,
 *  is the first). A dev cell of that set reads it as the trial world, the grader's world and the preflight probe's world;
 *  a held-out cell never does, so a sealed or held-out cell keeps the sealed root's world or world/seed/world.json. A set
 *  with no world/ directory, and every set before v0.4, is unchanged. */
export function setWorldPath(cell: Pick<Cell, 'task_set' | 'split'>, tasksRoot = 'tasks'): string | undefined {
  const set = taskSetName(cell);
  if (cell.split !== 'dev' || set === DEFAULT_TASK_SET) return undefined;
  const path = join(tasksRoot, 'multiuser', set, 'world', 'world.json');
  return existsSync(path) ? path : undefined;
}

/** The gbrain image tag scripts/build-gbrain-image.sh --world gives the brains built from a set's world. */
export const worldImageTag = (worldSha256: string): string => `harness-eval/gbrain:world-${worldSha256.slice(0, 12)}`;

export interface SetWorld { path: string; sha256: string; corpus_sha256: string; image: string }

/** The set world a run's gbrain cells share, or undefined when they read none. One gbrain image holds the brains of one
 *  world, so gbrain cells that read different worlds are refused (HE-GBRAIN-002); the other cells may mix worlds freely. */
export function gbrainSetWorld(cells: Array<Pick<Cell, 'id' | 'task_set' | 'split' | 'gbrain'>>, tasksRoot = 'tasks'): SetWorld | undefined {
  const gbrainCells = cells.filter((c) => c.gbrain);
  const paths = [...new Set(gbrainCells.map((c) => setWorldPath(c, tasksRoot) ?? 'the run world'))];
  if (paths.length > 1) throw new RunnerError('HE-GBRAIN-002', `gbrain cells ${gbrainCells.map((c) => c.id).join(', ')} read different worlds (${paths.join(', ')}); one gbrain image holds one world's brains. fix: put the cells of a set with its own world in a run of their own`);
  const path = gbrainCells.length ? setWorldPath(gbrainCells[0]!, tasksRoot) : undefined;
  if (!path) return undefined;
  const sha256 = sha256Of(readFileSync(path));
  return { path, sha256, corpus_sha256: corpusDigest(join(dirname(path), '..', 'corpus')), image: worldImageTag(sha256) };
}

/** The HE-GBRAIN-002 message body when a gbrain image was not built from the set world its cells read and that world's dev
 *  corpus pages, or, for cells that read no set world, when it was built from one; else null. */
export function setWorldImageProblem(image: string, inputs: { world_sha256?: string | null; dev_corpus_sha256?: string | null; heldout_corpus_sha256?: string | null; sealed?: boolean } | null, world: SetWorld | undefined): string | null {
  if (!world) return inputs?.dev_corpus_sha256 ? `gbrain image ${image} was built from a task set's own world (world ${String(inputs.world_sha256 ?? 'unrecorded').slice(0, 12)}, dev corpus ${inputs.dev_corpus_sha256.slice(0, 12)}) and these cells read the run's world, so its dev brains would hold another world's pages. fix: pass --gbrain-image with a build of the run's world (scripts/build-gbrain-image.sh tags harness-eval/gbrain:dev)` : null;
  if (inputs && inputs.sealed !== true && inputs.heldout_corpus_sha256 == null && inputs.world_sha256 === world.sha256 && inputs.dev_corpus_sha256 === world.corpus_sha256) return null;
  const got = inputs ? `world ${String(inputs.world_sha256 ?? 'unrecorded').slice(0, 12)} and dev corpus ${String(inputs.dev_corpus_sha256 ?? 'public').slice(0, 12)}${inputs.sealed === true || inputs.heldout_corpus_sha256 != null ? ', from a sealed root' : ''}` : 'no readable /opt/sidecar/image.json';
  return `gbrain image ${image} has ${got}; the cells read ${world.path} (world ${world.sha256.slice(0, 12)}, dev corpus ${world.corpus_sha256.slice(0, 12)}), so its dev brains would not hold that world's pages. fix: scripts/build-gbrain-image.sh --world ${world.path}, which tags ${world.image}, then run without --gbrain-image (or pass --gbrain-image ${world.image})`;
}

/** results/<run>/set-worlds.json: the set world each dev cell of a set with its own world reads, as { <cell id>: { path,
 *  sha256 } } with the path relative to the repository. The first dispatch writes it; a resume, regrade.ts, summarize-run.ts
 *  and compare-run.ts refuse (HE-RUN-008) when it is missing for such a cell or a world on disk no longer has its digest, so
 *  a world edited after a run never silently regrades, summarizes or compares that run's trials against other records. */
export const SET_WORLDS_FILE = 'set-worlds.json';

export function setWorldPins(cells: Array<Pick<Cell, 'id' | 'task_set' | 'split'>>, repoRoot: string): Record<string, { path: string; sha256: string }> {
  const out: Record<string, { path: string; sha256: string }> = {};
  for (const c of cells) {
    const p = setWorldPath(c, join(repoRoot, 'tasks'));
    if (p) out[c.id] = { path: relative(repoRoot, p), sha256: sha256Of(readFileSync(p)) };
  }
  return out;
}

/** The HE-RUN-008 message body when a run directory's set-worlds.json does not match the set worlds its cells read now. */
export function setWorldPinProblem(runDir: string, cells: Array<Pick<Cell, 'id' | 'task_set' | 'split'>>, repoRoot: string): string | null {
  const now = setWorldPins(cells, repoRoot);
  const file = join(runDir, SET_WORLDS_FILE);
  if (!existsSync(file)) return Object.keys(now).length ? `${file} is missing, so the set world cells ${Object.keys(now).join(', ')} read is not pinned; fix: rerun those cells under a new run id` : null;
  const pinned = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { path: string; sha256: string }>;
  const ids = [...new Set([...Object.keys(now), ...Object.keys(pinned)])].sort();
  const changed = ids.filter((id) => now[id]?.path !== pinned[id]?.path || now[id]?.sha256 !== pinned[id]?.sha256);
  if (!changed.length) return null;
  return `the set world of cell(s) ${changed.map((id) => `${id} (recorded ${pinned[id] ? `${pinned[id]!.path} ${pinned[id]!.sha256.slice(0, 12)}` : 'none'}, now ${now[id] ? `${now[id]!.path} ${now[id]!.sha256.slice(0, 12)}` : 'none'})`).join(', ')} changed since the run; fix: check out the commit the run recorded`;
}

/** The directory of one task of a cell. Every reader of a task directory (manifest, trial, report scripts) goes through here. */
export function taskDirFor(cell: Pick<Cell, 'task_set' | 'split'>, task: string, tasksRoot = 'tasks'): string {
  return join(taskSetDir(cell, tasksRoot), task);
}

export interface Prereg {
  schema_version: 1;
  run_id: string;
  question: string;
  tasks: Record<string, string[]>;
  cells: Cell[];
  wall_clock_s: Record<string, number>;
  spend_cap_usd: number;
  drop_order: string[];
  minimum_v01: string[];
  /** Required when a cell runs a held-out split, unless the preregistration is on the legacy list (runner/heldout/openings.ts). */
  heldout?: HeldoutBlock;
  /** internal-task (H10): the order trials run in, baked into manifest.json by plan (interleaveTrials). Absent, cell by cell as listed. */
  order?: RunOrder;
  /** Files staged outside git that the cells read, by the path the cells name. internal-task: a request set's entry with a sha256
   *  is the frozen digest, and plan refuses a staged set that differs (HE-PREREG-004). Other entries are notes for people. */
  inputs?: Record<string, unknown>;
  /** internal-task: the full gbrain commit this run's gbrain image is built at, when it is not gbrain/pin.json's (the pin stays the earlier
   *  run's). scripts/run-shard.sh builds the image at it, and preflight and run refuse an image that records another (HE-GBRAIN-016).
   *  Absent: the pin, as before. */
  gbrain_commit?: string;
  /** The tools/list count per surface that gbrain_commit serves, when it differs from gbrain/pin.json's surfaces.<s>.tools (the
   *  regression canary runs each stable release at its own commit, scripts/canary/gbrain/). Needs gbrain_commit; preflight compares
   *  the image with it in place of the pin's count. Absent: the pin's count, as before. */
  gbrain_surface_tools?: Partial<Record<'starter' | 'verbs', number>>;
}

/** internal-task (H10): `interleave-task` runs, repetition by repetition, the tasks in a seeded order and within each task its cells
 *  in a seeded order, so a drift in the provider over a shard's hours falls on every cell alike. internal-task: with blocks, the cells
 *  run block by block in the listed order (every cell in exactly one block), and each block is interleaved by task on its own
 *  with the same seed. A block's first (internal-task) names tasks that run before the block's other tasks, each part interleaved on its own. */
export interface RunOrder { kind: 'interleave-task'; seed: number; blocks?: RunOrderBlock[] }
export interface RunOrderBlock { name: string; cells: string[]; first?: string[] }

export interface Trial {
  id: string;
  cell: string;
  task: string;
  repetition: number;
  /** Multi-user: the task directory and its turn count, as priced. */
  task_dir?: string;
  turns?: number;
  /** Scripted: the Script played for this trial. */
  script?: string;
}

export interface Manifest {
  schema_version: 1;
  run_id: string;
  prereg_sha256: string;
  created_at: string;
  cells: Cell[];
  trials: Trial[];
  cost_ceiling_usd: number;
  per_cell_ceiling_usd: Record<string, number>;
  spend_cap_usd: number;
  trial_hours_at_cap: number;
  /** Sealed custody: the set whose held-out cells read the sealed root, and the opening receipt plan was given (and its sha256). */
  sealed?: { set: string; receipt_sha256: string; receipt: OpeningReceipt };
  /** internal-task (H10): the preregistered order `trials` is already in. run dispatches trials in manifest order, so --resume
   *  (which skips recorded trials) and --cells (which filters) keep it. */
  order?: RunOrder;
  /** internal-task: the preregistration's gbrain_commit, copied at plan; present only when the preregistration names one. */
  gbrain_commit?: string;
  /** The preregistration's gbrain_surface_tools, copied at plan; present only when it names them. */
  gbrain_surface_tools?: Partial<Record<'starter' | 'verbs', number>>;
  /** internal-task: a replication of a past run (runner/heldout/replication.ts), planned from its registered prereg.json. */
  replication_of?: ReplicationOf;
  /** internal-task Phase B: per skill-requests cell, the sha256 of its request set file at plan time and the set's row count. A private
   *  cell's trial records carry no per-row hash; this is the set's only fingerprint. run refuses a set that changed since plan. */
  request_sets?: Record<string, { set: string; sha256: string; rows: number }>;
}

/** The manifest's request_sets field, or nothing when no cell is a skill-requests cell. */
/** internal-task: the catalog a skills-at-scale cell's image must carry. A skill-requests cell names it; a set T cell at the same
 *  harness and rung takes its sibling's, so a set T-only shard is checked too. Undefined when neither applies. */
export function imageCatalogOf(c: Cell, all: Cell[]): string | undefined {
  if (c.catalog) return c.catalog;
  if (c.rung === undefined || !c.skill_arm) return undefined;
  return all.find((x) => x.harness === c.harness && x.rung === c.rung && x.catalog)?.catalog;
}

export function requestSetsOf(cells: Cell[], inputs?: Prereg['inputs']): { request_sets?: NonNullable<Manifest['request_sets']> } {
  const out: NonNullable<Manifest['request_sets']> = {};
  for (const c of cells) if (c.slice === SKILL_REQUESTS_SLICE && c.requests) {
    const got = sha256Of(readFileSync(c.requests));
    const want = (inputs?.[c.requests] as { sha256?: unknown } | undefined)?.sha256;
    if (typeof want === 'string' && want !== got) throw new RunnerError('HE-PREREG-004', `cell ${c.id}: the staged request set ${c.requests} has sha256 ${got.slice(0, 12)}, not ${want.slice(0, 12)}, the digest the preregistration's inputs freeze; stage the frozen set`);
    out[c.id] = { set: c.request_set!, sha256: got, rows: requestSetIds(c.requests).length };
  }
  return Object.keys(out).length ? { request_sets: out } : {};
}

/** internal-task: a harness-zero cell's config must be a set zero.ts knows (setNames: features.json, the derived ablations and
 *  candidates.json); plan and dry-run check it at load, preflight again against the checkout it will run. */
export function checkZeroConfig(c: Pick<Cell, 'id' | 'harness' | 'config'>): void {
  if (c.harness !== 'harness-zero' || c.config === undefined || zeroSetNames().includes(c.config)) return;
  throw new RunnerError('HE-ZERO-001', `cell ${c.id}: config ${JSON.stringify(c.config)} is not a Harness Zero set; fix: use one of ${zeroSetNames().join(', ')}`);
}

export function loadPrereg(path: string): { prereg: Prereg; sha256: string } {
  if (!existsSync(path)) throw new RunnerError('HE-PREREG-001', `preregistration not found: ${path}; fix: pass --prereg <docs/benchmarks/<run>/prereg.json>`);
  const raw = readFileSync(path, 'utf8');
  const prereg = JSON.parse(raw) as Prereg;
  if (prereg.schema_version !== 1) throw new RunnerError('HE-PREREG-002', `schema_version must be 1 (got ${String(prereg.schema_version)})`);
  if (!prereg.cells?.length) throw new RunnerError('HE-PREREG-003', 'no cells; fix: add at least one cell to the preregistration');
  prereg.tasks ??= {};
  if (prereg.gbrain_commit !== undefined && (typeof prereg.gbrain_commit !== 'string' || !/^[0-9a-f]{40}$/.test(prereg.gbrain_commit))) throw new RunnerError('HE-GBRAIN-016', `gbrain_commit must be a full 40-character gbrain sha (got ${JSON.stringify(prereg.gbrain_commit)}); fix: name the commit the run's gbrain image is built at, or drop the field to run gbrain/pin.json's`);
  if (prereg.gbrain_surface_tools !== undefined) {
    const t = prereg.gbrain_surface_tools as Record<string, unknown> | null;
    if (!prereg.gbrain_commit) throw new RunnerError('HE-GBRAIN-016', 'gbrain_surface_tools needs gbrain_commit: it states the tool counts of that commit, and a run of the pin uses gbrain/pin.json\'s');
    if (!t || typeof t !== 'object' || Array.isArray(t) || !Object.keys(t).length || Object.entries(t).some(([k, v]) => !(GBRAIN_SURFACES as readonly string[]).includes(k) || !Number.isSafeInteger(v) || (v as number) < 1)) throw new RunnerError('HE-GBRAIN-016', `gbrain_surface_tools must map surfaces (${GBRAIN_SURFACES.join(', ')}) to positive tool counts (got ${JSON.stringify(t)})`);
  }
  for (const c of prereg.cells) {
    const unknown = Object.keys(c).filter((k) => !CELL_KEYS.has(k));
    if (unknown.length) throw new RunnerError('HE-PREREG-007', `cell ${String(c.id)}: unknown key(s) ${unknown.join(', ')}; allowed: ${[...CELL_KEYS].join(', ')}`);
    if (c.task_set !== undefined && (typeof c.task_set !== 'string' || !/^[a-z0-9][a-z0-9.-]*(\/[a-z0-9][a-z0-9.-]*)?$/.test(c.task_set))) throw new RunnerError('HE-PREREG-007', `cell ${c.id}: task_set must be a name such as "v0.1", "v0.2" or "v0.4/rehearsal" (got ${JSON.stringify(c.task_set)})`);
    if (c.session_scope !== undefined && !['conversation', 'turn'].includes(c.session_scope)) throw new RunnerError('HE-PREREG-007', `cell ${c.id}: session_scope must be "conversation" or "turn" (got ${JSON.stringify(c.session_scope)})`);
    if (c.utility_models !== undefined && (!Array.isArray(c.utility_models) || !c.utility_models.length || c.utility_models.some((m) => typeof m !== 'string' || !/^[a-z]+:[A-Za-z0-9._-]+$/.test(m)))) throw new RunnerError('HE-PREREG-007', `cell ${c.id}: utility_models must be a non-empty list of provider:model ids (got ${JSON.stringify(c.utility_models)})`);
    if (c.log_sections !== undefined && typeof c.log_sections !== 'boolean') throw new RunnerError('HE-PREREG-007', `cell ${c.id}: log_sections must be true, false or absent (got ${JSON.stringify(c.log_sections)})`);
    if (c.skill_arm !== undefined && ((c.slice !== SET_T_SLICE && c.slice !== SKILL_REQUESTS_SLICE) || typeof c.skill_arm !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(c.skill_arm))) throw new RunnerError('HE-PREREG-007', `cell ${c.id}: skill_arm is a lowercase name such as "native" on a ${SET_T_SLICE} or ${SKILL_REQUESTS_SLICE} cell only (got ${JSON.stringify(c.skill_arm)} on slice ${c.slice})`);
    if (c.rung !== undefined && (c.skill_arm === undefined || !Number.isSafeInteger(c.rung) || c.rung < 1)) throw new RunnerError('HE-PREREG-007', `cell ${c.id}: rung is the catalog's skill count, a positive whole number on a skill-arm cell only (got ${JSON.stringify(c.rung)}${c.skill_arm === undefined ? ' on a cell with no skill_arm' : ''})`);
    checkSkillRequestsCell(c);
    if (c.log_sections === true && c.split === 'heldout') throw new RunnerError('HE-PREREG-007', `cell ${c.id}: log_sections cannot run on a held-out split; its unsalted digests would let a published usage log confirm held-out content. fix: drop log_sections from the cell`);
    if (c.log_sections === true && c.harness_mode === 'scripted') throw new RunnerError('HE-PREREG-007', `cell ${c.id}: log_sections needs a cell that calls a model; a scripted cell calls none. fix: drop log_sections from the cell`);
    checkInstallCell(c);
    checkFirstWowCell(c);
    if (c.memory_mode !== undefined && (!(MEMORY_MODES as readonly string[]).includes(c.memory_mode) || c.slice !== 'multiuser' || c.gbrain !== undefined || c.notes !== undefined || c.harness_mode === 'scripted')) throw new RunnerError('HE-RETURN-003', `cell ${c.id}: memory_mode is one of ${MEMORY_MODES.join(', ')} on a multiuser cell that runs a harness, with no gbrain sidecar and no notes store (got ${JSON.stringify(c.memory_mode)} on slice ${c.slice}); the gbrain arm installs gbrain in the harness image`);
    checkReturnCell(c);
    if (c.native_memory !== undefined && (c.native_memory !== 'off' || !NATIVE_MEMORY_PATHS[c.harness] || c.slice !== 'multiuser' || c.memory_mode !== undefined || c.gbrain !== undefined || c.notes !== undefined || c.harness_mode === 'scripted')) throw new RunnerError('HE-PREREG-007', `cell ${c.id}: native_memory is "off" or absent, on a multiuser cell of a harness with its own memory (${Object.keys(NATIVE_MEMORY_PATHS).join(', ')}), with no memory_mode, gbrain or notes (got ${JSON.stringify(c.native_memory)} on ${c.harness}); it removes the harness's own memory at each restart_before`);
    if (c.network !== undefined) {
      if (c.network !== 'internal' && c.network !== 'install') throw new RunnerError('HE-PREREG-007', `cell ${c.id}: network must be "internal" or absent, the default docker bridge, or "install" on a gbrain-install cell (got ${JSON.stringify(c.network)})`);
      if (c.harness_mode === 'scripted' || c.harness_mode === 'process') throw new RunnerError('HE-NET-001', `cell ${c.id}: network "internal" needs a harness container; harness_mode "${c.harness_mode}" runs none. fix: drop network or harness_mode`);
      if (c.slice === 'hello' || c.slice === 'smoke') throw new RunnerError('HE-NET-001', `cell ${c.id}: network "internal" is for multi-user trials; slice ${c.slice} runs through harnesses/run-trial.sh on the default bridge. fix: drop network from the cell`);
      if (existsSync(join('harnesses', c.harness, 'compose.yaml'))) throw new RunnerError('HE-NET-001', `cell ${c.id}: harness ${c.harness} is a compose stack (harnesses/${c.harness}/compose.yaml), which the runner does not move onto the internal network. fix: drop network from the cell`);
    }
    // Codex 0.165.0 calls chatgpt.com and other hosts directly when its plugins are on. The adapter turns them off, and a
    // Codex cell still runs only where nothing but the proxy, the world and the gbrain tap is reachable, so a direct connection the
    // config missed cannot happen either (harnesses/codex/README.md).
    if (c.harness === 'codex' && c.network !== 'internal' && c.network !== 'install') throw new RunnerError('HE-NET-001', `cell ${c.id}: harness codex needs network "internal" (Codex 0.165.0 calls chatgpt.com directly when its plugins are on; the internal network rules out any direct connection the config missed; harnesses/codex/README.md). fix: add "network": "internal" to the cell`);
    if (c.ablation !== undefined) checkAblation(c);
    // internal-task: Harness Zero reaches only the proxy, the world and the gbrain tap by design, and its config names a set from
    // harnesses/harness-zero/config; an unknown set would exit 2 before ready in every trial.
    if (c.harness === 'harness-zero' && c.network !== 'internal') throw new RunnerError('HE-NET-001', `cell ${c.id}: harness harness-zero needs network "internal" (harnesses/harness-zero/pin.json). fix: add "network": "internal" to the cell`);
    checkZeroConfig(c);
    checkCursorCell(c);
    if (!prereg.tasks[c.slice] && !c.tasks && c.slice !== 'multiuser' && c.slice !== SET_T_SLICE && c.slice !== SKILL_REQUESTS_SLICE && c.slice !== INSTALL_SLICE) throw new RunnerError('HE-PREREG-004', `cell ${c.id} names slice ${c.slice} but tasks.${c.slice} is missing`);
    const scripted = c.harness_mode === 'scripted';
    if (scripted && (c.harness !== 'scripted' || !['oracle', 'mutations'].includes(c.script ?? '')))
      throw new RunnerError('HE-PREREG-006', `cell ${c.id}: a scripted cell needs harness "scripted" and script "oracle" or "mutations"`);
    if (!scripted && c.model === 'none') throw new RunnerError('HE-PIN-002', `cell ${c.id}: model "none" is only valid for a scripted cell`);
    if (!scripted && !canonicalLookup(c.model)) throw new RunnerError('HE-PIN-002', `cell ${c.id}: model ${c.model} has no price in the dated price table runner/pricing/prices-<date>.json; fix: register its list price before any cell runs (a price change is a new dated file)`);
    if (!(c.repetitions >= 1)) throw new RunnerError('HE-PREREG-005', `cell ${c.id}: repetitions must be >= 1`);
    if (c.preamble !== undefined && (typeof c.preamble !== 'string' || !existsSync(c.preamble))) throw new RunnerError('HE-TASK-002', `cell ${c.id}: preamble not found at ${String(c.preamble)}; fix: name a committed file such as tasks/multiuser/_shared/preamble.md`);
    if (c.owner_card !== undefined && c.split === 'heldout') {
      // A held-out bank brings its own world and owner (scripts/sealed/seal.ts --world): its card is read from the sealed root
      // when the run is planned (buildManifest), never from the public checkout, where only the dev set's card is.
      if (c.owner_card !== HELDOUT_OWNER_CARD) throw new RunnerError('HE-TASK-002', `cell ${c.id}: a held-out cell's owner_card is ${JSON.stringify(HELDOUT_OWNER_CARD)}, the bank's own card in its sealed root (got ${JSON.stringify(c.owner_card)}); a card of the public checkout, such as the dev set's, is never handed to a held-out cell`);
    } else if (c.owner_card !== undefined) {
      if (typeof c.owner_card !== 'string' || !existsSync(c.owner_card) || !statSync(c.owner_card).isFile()) throw new RunnerError('HE-TASK-002', `cell ${c.id}: owner_card not found at ${String(c.owner_card)}; fix: name a committed file such as tasks/multiuser/owner-identity/world/owner-card.md`);
      const bytes = statSync(c.owner_card).size;
      if (bytes === 0 || bytes > OWNER_CARD_MAX_BYTES) throw new RunnerError('HE-TASK-002', `cell ${c.id}: owner_card ${c.owner_card} is ${bytes} bytes; the adapters take 1 to ${OWNER_CARD_MAX_BYTES}`);
    }
    if (c.owner_card !== undefined) {
      if (!(OWNER_CARD_HARNESSES as readonly string[]).includes(c.harness)) throw new RunnerError('HE-PREREG-005', `cell ${c.id}: owner_card is read by the ${OWNER_CARD_HARNESSES.join(', ')} adapters only, not ${c.harness}`);
    }
    if (c.notes !== undefined) {
      if (typeof c.notes !== 'boolean') throw new RunnerError('HE-PREREG-007', `cell ${c.id}: notes must be true, false or absent (got ${JSON.stringify(c.notes)})`);
      if (c.notes && c.gbrain !== undefined) throw new RunnerError('HE-PREREG-007', `cell ${c.id}: notes is arm N, the notes store with no gbrain; a cell carries notes or gbrain, not both. fix: drop gbrain from the cell, or notes for a gbrain arm`);
      if (c.notes && c.slice !== 'multiuser') throw new RunnerError('HE-PREREG-007', `cell ${c.id}: notes is for multiuser cells (the world serves the notes tools); got slice ${c.slice}`);
      const seed = c.notes && c.split === 'dev' ? setWorldPath(c) : undefined;
      if (c.notes && c.split === 'dev' && (!seed || !existsSync(notesSeedDir(seed, 'dev')))) throw new RunnerError('HE-TASK-002', `cell ${c.id}: notes seeds the store from the task set's people pages, tasks/multiuser/${taskSetName(c)}/corpus/dev/people beside its world/world.json, and there are none. fix: run notes cells on a set with people pages, such as task_set "owner-identity"`);
    }
    if (c.families !== undefined) {
      if (c.slice !== 'multiuser') throw new RunnerError('HE-PREREG-007', `cell ${c.id}: families is for multiuser cells; got slice ${c.slice}`);
      if (!Array.isArray(c.families) || !c.families.length || !c.families.every((f) => typeof f === 'string' && f.trim())) throw new RunnerError('HE-PREREG-007', `cell ${c.id}: families must be a non-empty list of task families such as ["owner_identity_I", "owner_identity_L"] (got ${JSON.stringify(c.families)})`);
    }
    if (c.gbrain !== undefined) {
      // Surface, install and embeddings are the ladder's orthogonal fields; HE-GBRAIN-001 names the field, the value and the allowed set.
      const bad = (field: string, value: unknown, allowed: readonly string[]) => new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain.${field} must be one of ${allowed.map((v) => JSON.stringify(v)).join(', ')} (gbrain/pin.json); got ${JSON.stringify(value)}`);
      if (!c.gbrain || typeof c.gbrain !== 'object') throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain must be an object such as {"surface": "starter"}; got ${JSON.stringify(c.gbrain)}`);
      if (!(GBRAIN_SURFACES as readonly string[]).includes(c.gbrain.surface as string)) throw bad('surface', c.gbrain.surface, GBRAIN_SURFACES);
      if (c.gbrain.install !== undefined && !(GBRAIN_INSTALLS as readonly string[]).includes(c.gbrain.install)) throw bad('install', c.gbrain.install, GBRAIN_INSTALLS);
      if (c.gbrain.embeddings !== undefined && !(GBRAIN_EMBEDDINGS as readonly string[]).includes(c.gbrain.embeddings)) throw bad('embeddings', c.gbrain.embeddings, GBRAIN_EMBEDDINGS);
      const installHarnesses: readonly string[] = c.gbrain.install === 'gbrain-installer' ? GBRAIN_INSTALLER_HARNESSES : GBRAIN_DOCS_HARNESSES;
      if (c.gbrain.install !== undefined && c.gbrain.install !== 'mcp' && !installHarnesses.includes(c.harness)) throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain.install "${c.gbrain.install}" is defined for harnesses ${installHarnesses.filter((h) => !h.startsWith('_')).join(', ')} (gbrain documents no ${c.gbrain.install} install for ${c.harness}; gbrain/pin.json "install")`);
      if (c.gbrain.embeddings !== undefined && c.gbrain.embeddings !== 'off' && c.gbrain.brain !== undefined && c.gbrain.brain !== 'bot-visible') throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain.embeddings ${c.gbrain.embeddings} needs the bot-visible brain; only the bot-visible brains are built with embeddings`);
      if (scripted) throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: a scripted cell cannot carry gbrain; a script plays the bot over world-MCP and has no harness to call the brain`);
      // internal-task: gbrain's own model route. Its calls leave through ANTHROPIC_BASE_URL only, so every model it may call is Anthropic and priced.
      if (c.gbrain.llm !== undefined && c.gbrain.llm !== 'off' && c.gbrain.llm !== 'proxy') throw bad('llm', c.gbrain.llm, ['off', 'proxy']);
      if (c.gbrain.llm !== 'proxy' && (c.gbrain.extraction_model !== undefined || c.gbrain.extraction_pin !== undefined || c.gbrain.llm_models !== undefined)) throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain.extraction_model, gbrain.extraction_pin and gbrain.llm_models need gbrain.llm "proxy"; a keyless sidecar makes no model call`);
      if (c.gbrain.llm === 'proxy') {
        if (typeof c.gbrain.extraction_model !== 'string') throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain.llm "proxy" needs gbrain.extraction_model, the facts extraction model gbrain must resolve (for example "anthropic:claude-haiku-5-5", gbrain's measured default through Anthropic); the sidecar refuses any other (HE-GBRAIN-022)`);
        if (c.gbrain.extraction_pin !== undefined && typeof c.gbrain.extraction_pin !== 'boolean') throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain.extraction_pin must be true or false; got ${JSON.stringify(c.gbrain.extraction_pin)}`);
        if (c.gbrain.llm_models !== undefined && !Array.isArray(c.gbrain.llm_models)) throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain.llm_models must be a list of provider:model ids; got ${JSON.stringify(c.gbrain.llm_models)}`);
        for (const m of [c.gbrain.extraction_model, ...(c.gbrain.llm_models ?? [])]) {
          if (typeof m !== 'string' || !/^anthropic:[A-Za-z0-9._-]+$/.test(m)) throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain's own model route serves Anthropic models only (it sets ANTHROPIC_BASE_URL); got ${JSON.stringify(m)}`);
          if (!canonicalLookup(m)) throw new RunnerError('HE-PIN-002', `cell ${c.id}: gbrain model ${m} has no price in the dated price table runner/pricing/prices-<date>.json; fix: register its list price before any cell runs (a price change is a new dated file)`);
        }
      }
      // Company brain: brain and scope are additive; a cell without them is the gbrain arm's cell.
      // Member brain: brain "member" carries member tokens and ingest tokens; ingest "live" needs it.
      if (c.gbrain.brain !== undefined && c.gbrain.brain !== 'bot-visible' && c.gbrain.brain !== 'company' && c.gbrain.brain !== 'member') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.brain must be "bot-visible", "company" or "member"; got ${JSON.stringify(c.gbrain.brain)}`);
      if (c.gbrain.scope !== undefined && c.gbrain.scope !== 'member' && c.gbrain.scope !== 'sources' && c.gbrain.scope !== 'member-sources' && c.gbrain.scope !== 'open') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.scope must be "member", "sources", "member-sources", "open" or absent; got ${JSON.stringify(c.gbrain.scope)}`);
      // internal-task: "open" is the opt-in for live ingestion under the unscoped bot token (the leak eval's open arm), and nothing else.
      if (c.gbrain.scope === 'open' && (c.gbrain.brain !== 'member' || c.gbrain.ingest !== 'live')) throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.scope "open" is the opt-in for live ingestion under the trial's unscoped token and needs gbrain.brain "member" and gbrain.ingest "live" (got brain ${JSON.stringify(c.gbrain.brain ?? 'bot-visible')}, ingest ${JSON.stringify(c.gbrain.ingest ?? 'off')}); a cell without live ingestion and without member scope already reads under the unscoped token, so it needs no opt-in. fix: set gbrain: {surface: "starter", brain: "member", scope: "open", ingest: "live"}, or drop scope`);
      if (c.gbrain.scope !== undefined && c.gbrain.brain !== 'company' && c.gbrain.brain !== 'member' && !(c.gbrain.serves === 'several' && c.gbrain.scope === 'member')) throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.scope "${c.gbrain.scope}" needs gbrain.brain "company" or "member"; only those brains carry member tokens and per-member source grants`);
      if (c.gbrain.ingest !== undefined && c.gbrain.ingest !== 'off' && c.gbrain.ingest !== 'live') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.ingest must be "off", "live" or absent; got ${JSON.stringify(c.gbrain.ingest)}`);
      if (c.gbrain.ingest === 'live' && c.gbrain.brain !== 'member') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.ingest "live" needs gbrain.brain "member"; only the member brain carries the per-source ingest tokens (gbrain/README.md, "The member brain")`);
      if (c.gbrain.ingest === 'live' && c.harness_mode === 'process') throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain.ingest "live" runs in docker mode only; in process mode the harness runs as the runner's user and could read the ingest tokens under the trial directory. fix: drop harness_mode "process" from the cell`);
      // internal-task: "member-sources" keeps the member-token layer of "member" and adds the member's source_ids, so it satisfies the rule too.
      // internal-task: "open" says so on purpose; a cell that leaves scope out (or names "sources") is still refused.
      if (c.gbrain.ingest === 'live' && c.gbrain.scope !== 'member' && c.gbrain.scope !== 'member-sources' && c.gbrain.scope !== 'open') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.ingest "live" needs gbrain.scope "member" or "member-sources"; without the member's own token the tap reads under the trial's unscoped token and every member's ingested DM facts come back to every requester, a leak built into the arm. A cell that measures that leak on purpose opts in with gbrain.scope "open"`);
      // internal-task (the access-rules rerun): access "rules" is the member brain's read gate; only member tokens read through it.
      if (c.gbrain.access !== undefined && c.gbrain.access !== 'rules') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.access must be "rules" or absent; got ${JSON.stringify(c.gbrain.access)}`);
      if (c.gbrain.access === 'rules' && (c.gbrain.brain !== 'member' || c.gbrain.scope !== 'member')) throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.access "rules" needs gbrain.brain "member" and gbrain.scope "member" (got brain ${JSON.stringify(c.gbrain.brain ?? 'bot-visible')}, scope ${JSON.stringify(c.gbrain.scope ?? 'none')}); only the member brain is built with folder rules, and only the members' own bound tokens read through them`);
      if (c.gbrain.access === 'rules' && c.gbrain.ingest === 'live') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.access "rules" runs without live ingestion; the ingested facts land outside the folder rules, where every member token reads them`);
      // internal-task: channel_remember chooses the token of a shared-channel remember, so it exists only where the tap presents member tokens.
      if (c.gbrain.channel_remember !== undefined && c.gbrain.channel_remember !== 'member' && c.gbrain.channel_remember !== 'conversation') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.channel_remember must be "member", "conversation" or absent; got ${JSON.stringify(c.gbrain.channel_remember)}`);
      if (c.gbrain.channel_remember !== undefined && c.gbrain.scope !== 'member' && c.gbrain.scope !== 'member-sources') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.channel_remember needs gbrain.scope "member" or "member-sources" (got ${JSON.stringify(c.gbrain.scope ?? 'none')}); only there does a remember carry the requesting member's token`);
      if (c.gbrain.channel_remember === 'conversation' && c.gbrain.brain !== 'member') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.channel_remember "conversation" needs gbrain.brain "member"; only the member brain carries the per-source ingest tokens it writes with`);
      if (c.gbrain.channel_remember === 'conversation' && c.gbrain.access === 'rules') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.channel_remember "conversation" runs without access "rules"; a channel-source fact lands outside the folder rules, where every member token reads it`);
      if (c.gbrain.channel_remember === 'conversation' && c.harness_mode === 'process') throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: gbrain.channel_remember "conversation" runs in docker mode only; in process mode the harness runs as the runner's user and could read the ingest tokens under the trial directory. fix: drop harness_mode "process" from the cell`);
      // internal-task: serves "several" has two shapes, the refused company arm and the installer's member-key arm on the bot-visible brain.
      if (c.gbrain.serves !== undefined && c.gbrain.serves !== 'several') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.serves must be "several" or absent; got ${JSON.stringify(c.gbrain.serves)}`);
      if (c.gbrain.labels !== undefined && c.gbrain.serves !== 'several') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.labels needs gbrain.serves "several" with the member-key shape; the labels are read only by member-bound keys`);
      if (c.gbrain.serves === 'several') {
        const g = c.gbrain;
        const refused = g.brain === 'company' && g.scope === undefined && (g.install ?? 'mcp') === 'mcp';
        // internal-task: the member-key shape also runs with the plain MCP install (the told arm), the installer left out.
        const memberKeys = (g.brain ?? 'bot-visible') === 'bot-visible' && (g.install === 'gbrain-installer' || (g.install ?? 'mcp') === 'mcp') && g.scope === 'member';
        // internal-task: the member-key shape on the company brain, for bots several people talk to; the labels are its read gate.
        const companyMemberKeys = g.brain === 'company' && g.scope === 'member' && (g.install ?? 'mcp') === 'mcp' && g.labels === 'readers';
        if (g.ingest === 'live' || g.access !== undefined || g.channel_remember !== undefined || (g.embeddings ?? 'off') !== 'off') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.serves "several" runs without live ingestion, access rules, channel_remember or embeddings; the labelling adds gbrain's own people/<member>/ rules and member keys, and nothing else may change what a read returns`);
        if (g.labels !== undefined && g.labels !== 'readers') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.labels must be "readers" or absent; got ${JSON.stringify(g.labels)}`);
        if (g.labels === 'readers' && (!(memberKeys || companyMemberKeys) || c.split !== 'dev')) throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.labels "readers" needs a member-key shape (bot-visible brain, install "gbrain-installer" or "mcp", scope "member"; or company brain, scope "member") on the dev split; only the dev bot-visible and company brains are built with reader labels, and only member keys read through them (got brain ${JSON.stringify(g.brain ?? 'bot-visible')}, scope ${JSON.stringify(g.scope ?? 'none')}, split ${c.split})`);
        if (!refused && !memberKeys && !companyMemberKeys) throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: gbrain.serves "several" takes three shapes: {"surface": "starter", "brain": "company", "serves": "several"} (no scope or install: the unbound token, refused), {"surface": "starter", "install": "gbrain-installer", "brain": "bot-visible", "scope": "member", "serves": "several"} (each member's own key) or {"surface": "starter", "brain": "company", "scope": "member", "serves": "several", "labels": "readers"} (each member's own key on the reader-labelled company brain); got brain ${JSON.stringify(g.brain ?? 'bot-visible')}, install ${JSON.stringify(g.install ?? 'mcp')}, scope ${JSON.stringify(g.scope ?? 'none')}`);
      }
    }
    // internal-task-a (internal-task-b plan v3, M1): QM's memory-provider config reaches gbrain only through MEMORY_PROVIDER_CONFIG, so it needs a
    // QM harness in docker (the client secret stays in the compose stack) and a gbrain sidecar behind the tap, served over MCP.
    if (c.config === MEMORY_PROVIDER_CONFIG_NAME) {
      if (c.harness !== 'qm') throw new RunnerError('HE-PREREG-007', `cell ${c.id}: config "${MEMORY_PROVIDER_CONFIG_NAME}" is QM's memory-provider route; harness ${c.harness} has none. fix: drop config or use harness qm`);
      if (c.slice === 'hello' || c.slice === 'smoke' || c.slice === SET_T_SLICE || c.slice === SKILL_REQUESTS_SLICE) throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: config "${MEMORY_PROVIDER_CONFIG_NAME}" is wired for multi-user trials only; slice ${c.slice} runs through harnesses/run-trial.sh, which passes neither the config nor the provider wiring, so QM would run as plain pi with no gbrain. fix: use slice multiuser`);
      if (c.harness_mode !== undefined && c.harness_mode !== 'docker') throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: config "${MEMORY_PROVIDER_CONFIG_NAME}" runs in docker mode only; the provider's client secret goes to QM core's container and nowhere else. fix: drop harness_mode`);
      if (!c.gbrain) throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: config "${MEMORY_PROVIDER_CONFIG_NAME}" recalls from the trial's gbrain sidecar; the cell carries no gbrain. fix: add gbrain, such as {"surface": "starter", "brain": "member", "scope": "member", "ingest": "live"}`);
      if (c.gbrain.install !== undefined && c.gbrain.install !== 'mcp') throw new RunnerError('HE-GBRAIN-001', `cell ${c.id}: config "${MEMORY_PROVIDER_CONFIG_NAME}" reaches gbrain over MCP from QM core; gbrain.install "${c.gbrain.install}" installs into the harness. fix: drop gbrain.install`);
      if (c.gbrain.access === 'rules') throw new RunnerError('HE-GBRAIN-003', `cell ${c.id}: config "${MEMORY_PROVIDER_CONFIG_NAME}" with gbrain.access "rules" is untested: the provider reads whole-brain under the trial's unscoped token, which no folder rule binds, and no preregistration has asked for the combination. fix: drop gbrain.access, or preregister the combination with its own preflight`);
    }
  }
  if (!(prereg.spend_cap_usd > 0)) throw new RunnerError('HE-BUDGET-002', 'spend_cap_usd must be > 0; the cap is written into the preregistration, never passed ad hoc');
  if (prereg.order !== undefined) {
    const o = prereg.order as Partial<RunOrder> | null;
    if (!o || typeof o !== 'object' || o.kind !== 'interleave-task' || !Number.isSafeInteger(o.seed) || Object.keys(o).some((k) => k !== 'kind' && k !== 'seed' && k !== 'blocks')) throw new RunnerError('HE-PREREG-008', `order must be {"kind": "interleave-task", "seed": <integer>[, "blocks": [{"name", "cells"}, ...]]} or absent (got ${JSON.stringify(prereg.order)})`);
    if (o.blocks !== undefined) orderBlocksProblem(o.blocks, prereg.cells.map((c) => c.id));
  }
  return { prereg, sha256: createHash('sha256').update(raw).digest('hex') };
}

/** internal-task: an order's blocks name every cell exactly once, each block by a unique name and at least one cell. */
function orderBlocksProblem(blocks: unknown, cellIds: string[]): void {
  const bad = (why: string) => { throw new RunnerError('HE-PREREG-008', `order.blocks: ${why}`); };
  if (!Array.isArray(blocks) || !blocks.length) bad('must be a non-empty list of {name, cells}');
  const seen = new Map<string, string>();
  const names = new Set<string>();
  for (const b of blocks as Array<Partial<RunOrderBlock>>) {
    if (!b || typeof b !== 'object' || Object.keys(b).some((k) => k !== 'name' && k !== 'cells' && k !== 'first')) bad(`each block is {name, cells[, first]} (got ${JSON.stringify(b)})`);
    if (b.first !== undefined && (!Array.isArray(b.first) || !b.first.length || b.first.some((t) => typeof t !== 'string' || !t) || new Set(b.first).size !== b.first.length)) bad(`block ${b.name} first must be a non-empty list of distinct task ids`);
    if (typeof b.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(b.name) || names.has(b.name)) bad(`block name ${JSON.stringify(b.name)} must be a unique lowercase name`);
    names.add(b.name!);
    if (!Array.isArray(b.cells) || !b.cells.length) bad(`block ${b.name} lists no cells`);
    for (const id of b.cells!) {
      if (!cellIds.includes(id)) bad(`block ${b.name} names ${JSON.stringify(id)}, which is not a cell`);
      if (seen.has(id)) bad(`cell ${id} is in blocks ${seen.get(id)} and ${b.name}`);
      seen.set(id, b.name!);
    }
  }
  const missing = cellIds.filter((id) => !seen.has(id));
  if (missing.length) bad(`every cell must be in one block; missing ${missing.join(', ')}`);
}

/** A cell's ablation at plan time: the shape, a multi-user harness cell, the map file present with the preregistered
 *  sha256, the layers a subset of the map's, and the map made for this cell's harness, model and a golden-tested wire. */
function checkAblation(c: Cell): void {
  const bad = (why: string) => new RunnerError('HE-PREREG-007', `cell ${c.id}: ablation ${why}`);
  const a = c.ablation as unknown as Record<string, unknown>;
  if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).sort().join(',') !== 'layers,map,map_sha256' || typeof a.map !== 'string' || typeof a.map_sha256 !== 'string' || !Array.isArray(a.layers))
    throw bad(`must be {"map": <layer map path>, "map_sha256": <its sha256>, "layers": [<layer>, ...]} (got ${JSON.stringify(a)})`);
  if (c.slice !== 'multiuser' || c.harness_mode === 'scripted') throw bad(`runs on multi-user harness cells only (slice ${c.slice}, harness_mode ${c.harness_mode ?? 'docker'})`);
  if (!existsSync(a.map)) throw bad(`map ${a.map} not found`);
  let map: ReturnType<typeof loadBinding>['map'];
  try { map = loadBinding(c.ablation!).map; } catch (e) { throw bad((e as Error).message); }
  const wire = wireOfModel(c.model);
  if (map.harness !== c.harness || `${c.model.slice(0, c.model.indexOf(':'))}:${map.model}` !== c.model || wire !== map.wire)
    throw bad(`map ${a.map} is for ${map.harness} on ${map.model} over ${map.wire}, not this cell's ${c.harness} on ${c.model} over ${wire ?? 'an unknown wire'}`);
  if (!GOLDEN_WIRES.includes(map.wire)) throw bad(`wire ${map.wire} has no golden test (runner/proxy/ablate.ts GOLDEN_WIRES)`);
  if (c.utility_models?.includes(c.model)) throw bad(`cannot run with the cell's own model ${c.model} in utility_models: the filter passes housekeeping requests through untouched`);
}

/** Price of one unit of the cell's ceiling: a trial for single-shot slices, a turn for multiuser, at the rates of the UTC day of `at`. Scripted cells cost nothing. */
export function ceilingUsd(cell: Cell, at = new Date()): number {
  if (cell.harness_mode === 'scripted') return 0;
  const price = priceOnDate(canonicalLookup(cell.model)!, at);
  return (cell.ceiling.input_tokens * price.input + cell.ceiling.output_tokens * price.output) / 1e6;
}

export interface ManifestOptions {
  /** Where tasks/ lives; the default is the repository's tasks directory. Tests point it at fixtures. */
  tasksRoot?: string;
  /** Sealed custody: the held-out cells of sealedSet read their tasks from <sealedRoot>/tasks, and their trials record task
   *  and script paths relative to sealedRoot. */
  sealedRoot?: string;
  sealedSet?: string;
}

/** Whether a cell reads the sealed root: a held-out cell of the sealed set. */
export const isSealedCell = (cell: Pick<Cell, 'split' | 'task_set'>, sealedSet: string | undefined): boolean => !!sealedSet && cell.split === 'heldout' && taskSetName(cell) === sealedSet;

/** The sets in sealed custody that the cells run held-out cells of (checked against the set's MANIFEST.json under root). */
export function sealedSetsOf(cells: Array<Pick<Cell, 'split' | 'task_set'>>, root = process.cwd()): string[] {
  const sets = [...new Set(cells.filter((c) => c.split === 'heldout').map(taskSetName))];
  return sets.filter((s) => isSealed(readManifest(heldoutSet(s, root)))).sort();
}

/** worldPath is the root's world/world.json for a multiuser opening, and the public world (the path a dev run reads) for a
 *  repo set's, which has no world (runner/heldout/sealed.ts). */
export interface SealedContext { root: string; set: string; receipt: OpeningReceipt; receipt_sha256: string; worldPath: string }

/** The sealed context whose gbrain sidecar image is built from the sealed root: a multiuser opening. A repo set has no world
 *  slice or corpus, so its run keeps the public gbrain image for any gbrain sidecar cell beside it (the return gbrain arms
 *  install gbrain in the harness image, harnesses/_first-wow/build.sh). */
export const sealedBrain = (s: SealedContext | undefined): SealedContext | undefined => (s && receiptKind(s.receipt) === 'multiuser' ? s : undefined);

/**
 * Check a sealed root and its opening receipt before any sealed task or record is read: both flags given (HE-SEALED-001),
 * the root outside every git checkout (HE-SEALED-002), the receipt naming this run, its preregistration bytes, candidate
 * and label and matching the set's public commitments, and when the manifest holds a copy, naming the same opening (HE-SEALED-003),
 * and the root's task tree, slice, corpus pages and merged world matching the receipt (HE-SEALED-004).
 */
export function openSealedContext(o: { sealedRoot?: string; receiptPath?: string; set: string; runId: string; preregSha: string; candidate?: string; label?: string; expectReceipt?: OpeningReceipt; root?: string }): SealedContext {
  const root = o.root ?? process.cwd();
  if (!o.sealedRoot || !o.receiptPath) throw new RunnerError('HE-SEALED-001', `run ${o.runId} has held-out cells of set ${o.set}, which is in sealed custody; pass --sealed-root <the custodian's opened root> and --opening-receipt <its opening-receipt.json> (scripts/sealed/open.ts; docs/sealed-custody.md)`);
  if (!existsSync(o.sealedRoot) || !existsSync(o.receiptPath)) throw new RunnerError('HE-SEALED-001', `--sealed-root ${o.sealedRoot} or --opening-receipt ${o.receiptPath} does not exist`);
  const inside = spawnSync('git', ['-C', o.sealedRoot, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
  if (inside.status === 0 && inside.stdout.trim() === 'true') throw new RunnerError('HE-SEALED-002', `--sealed-root ${o.sealedRoot} is inside a git work tree; sealed plaintext stays outside every checkout (scripts/sealed/open.ts writes it under ~/.capy/work/sealed/<run_id>)`);
  const bytes = readFileSync(o.receiptPath);
  const receiptSha = sha256Of(bytes);
  let receipt: OpeningReceipt;
  try { receipt = readReceipt(o.receiptPath); } catch (e) { throw new RunnerError('HE-SEALED-003', `--opening-receipt ${o.receiptPath} is not JSON (${e instanceof Error ? e.name : 'error'}); the parser's message is withheld, since it quotes the input`); }
  const differs = o.expectReceipt ? openingDiff(receipt, o.expectReceipt) : [];
  if (differs.length) throw new RunnerError('HE-SEALED-003', `--opening-receipt ${o.receiptPath} is not the opening plan copied into the manifest (it differs in ${differs.join(', ')}); a run reads only the opening it was planned with (a resumed receipt of that same opening is accepted)`);
  const problems = receiptProblems(receipt, { run_id: o.runId, prereg_sha256: o.preregSha, set: o.set, candidate_sha256: o.candidate, label: o.label }, readManifest(heldoutSet(o.set, root)));
  if (problems.length) throw new RunnerError('HE-SEALED-003', `the opening receipt does not bind this run: ${problems.join('; ')}`);
  let rootProblems: string[];
  try { rootProblems = verifySealedRoot(o.sealedRoot, receipt, root); } catch (e) { throw new RunnerError('HE-SEALED-004', `the sealed root ${o.sealedRoot} could not be read (${e instanceof Error ? e.name : 'error'}); the message is withheld, since it can name a sealed task path; fix: reopen with scripts/sealed/open.ts (the same run id resumes)`); }
  if (rootProblems.length) throw new RunnerError('HE-SEALED-004', `the sealed root does not match its opening receipt: ${rootProblems.join('; ')}; fix: reopen with scripts/sealed/open.ts (the same run id resumes)`);
  const abs = resolve(o.sealedRoot);
  return { root: abs, set: o.set, receipt, receipt_sha256: receiptSha, worldPath: receiptKind(receipt) === 'repo' ? DEFAULT_WORLD_PATH : join(abs, 'world', 'world.json') };
}

export function cellTasks(prereg: Prereg, cell: Cell, tasksRoot = 'tasks'): string[] {
  const explicit = cell.tasks?.length ? { list: cell.tasks, from: 'cell.tasks' } : prereg.tasks[cell.slice]?.length ? { list: prereg.tasks[cell.slice]!, from: `prereg.tasks.${cell.slice}` } : null;
  if (cell.slice === SKILL_REQUESTS_SLICE) {
    const all = requestSetIds(cell.requests!, cell.half ?? 'all');
    const missing = (explicit?.list ?? []).filter((t) => !all.includes(t));
    if (missing.length) throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: ${explicit!.from} names ${missing.join(', ')} but the cell's request set (half ${cell.half ?? 'all'}) has no such row`);
    if (!all.length) throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: request set ${cell.requests} has no rows in half ${cell.half ?? 'all'}`);
    return explicit?.list ?? all;
  }
  if (cell.slice === INSTALL_SLICE) {
    if (explicit && (explicit.list.length !== 1 || explicit.list[0] !== INSTALL_TASK)) throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: ${explicit.from} names ${explicit.list.join(', ')}, but a ${INSTALL_SLICE} cell has the one task ${INSTALL_TASK} (tasks/gbrain-install/)`);
    return [INSTALL_TASK];
  }
  if (cell.slice === SET_T_SLICE) {
    const all = setTTaskIds(tasksRoot);
    const missing = (explicit?.list ?? []).filter((t) => !all.includes(t));
    if (missing.length) throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: ${explicit!.from} names ${missing.join(', ')} but set T has no such task under ${join(tasksRoot, SET_T_DIR)}/; fix: list set T task ids (tasks/skill-resolver/T/README.md)`);
    if (!explicit && !all.length) throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: no set T tasks under ${join(tasksRoot, SET_T_DIR)}/`);
    return explicit?.list ?? all;
  }
  if (cell.slice !== 'multiuser') {
    if (explicit) return explicit.list;
    throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: no tasks in tasks.${cell.slice} or cell.tasks; fix: add the task list`);
  }
  const dir = taskSetDir(cell, tasksRoot);
  if (taskSetName(cell) !== DEFAULT_TASK_SET && !existsSync(join(tasksRoot, 'multiuser', taskSetName(cell))) && !(cell.memory_mode && existsSync(join(tasksRoot, 'repo', taskSetName(cell))))) throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: task_set "${cell.task_set}" has no directory ${join(tasksRoot, 'multiuser', taskSetName(cell))}/; fix: name an existing set (v0.1 is tasks/multiuser/<split>/) or add the tree (docs/tasks.md)`);
  const inFamilies = (ids: string[]) => {
    if (!cell.families) return ids;
    const kept = ids.filter((t) => cell.families!.includes(loadTask(join(dir, t)).family ?? ''));
    if (!kept.length) throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: no task of set ${taskSetName(cell)} is in families ${cell.families.join(', ')}`);
    return kept;
  };
  if (explicit) {
    const missing = explicit.list.filter((t) => !existsSync(join(dir, t, 'task.toml')));
    if (missing.length) throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: ${explicit.from} names ${missing.join(', ')} but task set ${taskSetName(cell)} has no such task under ${dir}/; fix: list tasks of that set, or set task_set to the set the list belongs to`);
    return inFamilies(explicit.list);
  }
  const found = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'task.toml'))).map((d) => d.name).sort() : [];
  if (!found.length) throw new RunnerError('HE-PREREG-004', `cell ${cell.id}: no tasks in tasks.multiuser, cell.tasks or ${dir} (task set ${taskSetName(cell)}); fix: add the task list or the task directories`);
  return inFamilies(found);
}

/** internal-task (R113): one stage of a run planned in two. Within each task family (task.toml family), the run's tasks sorted
 *  by id alternate between halves, the 1st, 3rd, 5th ... in half 1 and the rest in half 2, so a half holds half of every
 *  family and every cell runs the same tasks in it. familyOf reads a trial's task family from its task directory. */
export function taskHalf<T extends Pick<Trial, 'task' | 'task_dir'>>(trials: T[], half: 1 | 2, familyOf: (trial: T) => string): string[] {
  const byFamily = new Map<string, Set<string>>();
  for (const t of trials) {
    if (!t.task_dir) throw new RunnerError('HE-RUN-002', `--task-half splits multi-user tasks, and trial task ${t.task} has no task directory`);
    const f = familyOf(t);
    if (!byFamily.has(f)) byFamily.set(f, new Set());
    byFamily.get(f)!.add(t.task);
  }
  return [...byFamily.keys()].sort().flatMap((f) => [...byFamily.get(f)!].sort().filter((_, i) => i % 2 === half - 1)).sort();
}

export function buildManifest(prereg: Prereg, sha256: string, now = new Date().toISOString(), opts: ManifestOptions = {}): Manifest {
  const trials: Trial[] = [];
  const perCell: Record<string, number> = {};
  let hours = 0;
  for (const cell of prereg.cells) {
    const sealedCell = isSealedCell(cell, opts.sealedSet) && !!opts.sealedRoot;
    const tasksRoot = sealedCell ? join(opts.sealedRoot!, 'tasks') : (opts.tasksRoot ?? 'tasks');
    const stored = (p: string) => (sealedCell ? relative(opts.sealedRoot!, p) : p);
    if (cell.owner_card !== undefined && cell.split === 'heldout') {
      const card = sealedCell ? join(opts.sealedRoot!, cell.owner_card) : null;
      const bytes = card && existsSync(card) && statSync(card).isFile() ? statSync(card).size : 0;
      if (!bytes || bytes > OWNER_CARD_MAX_BYTES) throw new RunnerError('HE-TASK-002', `cell ${cell.id}: a held-out cell's owner card is ${HELDOUT_OWNER_CARD} of its set's sealed root, and ${card ? `the root has ${bytes ? `one of ${bytes} bytes; the adapters take 1 to ${OWNER_CARD_MAX_BYTES}` : 'none'}` : 'this plan has no sealed root for the cell'}; fix: open a set sealed with its own world (scripts/sealed/seal.ts --world) and plan with --sealed-root`);
    }
    const tasks = cellTasks(prereg, cell, tasksRoot);
    const unit = ceilingUsd(cell, new Date(now));
    let cellUsd = 0;
    for (const task of tasks) {
      if (cell.slice !== 'multiuser') {
        cellUsd += unit * cell.repetitions;
        for (let r = 1; r <= cell.repetitions; r++) trials.push({ id: `${prereg.run_id}/${cell.id}/${task}/r${r}`, cell: cell.id, task, repetition: r });
        continue;
      }
      const dir = taskDirFor(cell, task, tasksRoot);
      const turns = taskTurnCount(dir);
      if (!turns) throw new RunnerError('HE-TASK-001', `cell ${cell.id}: ${dir}/task.toml is missing or has no turns; fix: add the task (docs/tasks.md) or drop it from the cell`);
      if (taskHasTimers(dir) && cell.harness_mode !== 'scripted' && !timerTurnsCertified(cell.harness)) throw new RunnerError('HE-PREREG-009', `cell ${cell.id}: task ${task} has [clock] timers, and harness ${cell.harness} is not certified for timer turns (harnesses/clock-capabilities.json); fix: run it on a certified harness or drop the task from the cell`);
      const scripts: Array<{ name: string; path: string } | null> = cell.script === 'oracle' ? [{ name: 'oracle', path: join(dir, 'oracle.json') }]
        : cell.script === 'mutations' ? listMutations(dir, cell.id)
        : [null];
      for (const s of scripts) {
        cellUsd += (turns * unit + embeddingAllowanceUsd(cell.gbrain)) * cell.repetitions;
        for (let r = 1; r <= cell.repetitions; r++) {
          const id = s ? `${prereg.run_id}/${cell.id}/${task}/${s.name}/r${r}` : `${prereg.run_id}/${cell.id}/${task}/r${r}`;
          trials.push({ id, cell: cell.id, task, repetition: r, task_dir: stored(dir), turns, ...(s ? { script: stored(s.path) } : {}) });
        }
      }
    }
    perCell[cell.id] = +cellUsd.toFixed(2);
    hours += (trials.filter((t) => t.cell === cell.id).length * (prereg.wall_clock_s[cell.slice] ?? 0)) / 3600;
  }
  const ceiling = +Object.values(perCell).reduce((a, b) => a + b, 0).toFixed(2);
  const cellOrder = prereg.cells.map((c) => c.id);
  const ordered = !prereg.order ? trials
    : prereg.order.blocks ? prereg.order.blocks.flatMap((b) => {
      const mine = trials.filter((t) => b.cells.includes(t.cell));
      if (!b.first) return interleaveTrials(mine, cellOrder, prereg.order!.seed);
      const first = new Set(b.first);
      return [...interleaveTrials(mine.filter((t) => first.has(t.task)), cellOrder, prereg.order!.seed), ...interleaveTrials(mine.filter((t) => !first.has(t.task)), cellOrder, prereg.order!.seed)];
    })
    : interleaveTrials(trials, cellOrder, prereg.order.seed);
  return { schema_version: 1, run_id: prereg.run_id, prereg_sha256: sha256, created_at: now, cells: prereg.cells, trials: ordered, cost_ceiling_usd: ceiling, per_cell_ceiling_usd: perCell, spend_cap_usd: prereg.spend_cap_usd, trial_hours_at_cap: +hours.toFixed(1), ...(prereg.order ? { order: prereg.order } : {}), ...(prereg.gbrain_commit ? { gbrain_commit: prereg.gbrain_commit } : {}), ...(prereg.gbrain_surface_tools ? { gbrain_surface_tools: prereg.gbrain_surface_tools } : {}), ...requestSetsOf(prereg.cells, prereg.inputs) };
}

/** internal-task (H10): the interleave-task order. For each repetition in ascending order, the tasks (sorted, then shuffled) and within
 *  each task its trials (in cell order, then shuffled), all from one seeded generator (runner/stats/paired.ts seededRandom), so
 *  the same preregistration gives the same order on every machine. */
export function interleaveTrials(trials: Trial[], cellOrder: string[], seed: number): Trial[] {
  const rng = seededRandom(seed);
  const shuffle = <T>(xs: T[]): T[] => { for (let i = xs.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [xs[i], xs[j]] = [xs[j]!, xs[i]!]; } return xs; };
  const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const rank = (t: Trial) => cellOrder.indexOf(t.cell);
  const out: Trial[] = [];
  for (const rep of [...new Set(trials.map((t) => t.repetition))].sort((a, b) => a - b)) {
    const mine = trials.filter((t) => t.repetition === rep);
    for (const task of shuffle([...new Set(mine.map((t) => t.task))].sort(byBytes))) {
      out.push(...shuffle(mine.filter((t) => t.task === task).sort((a, b) => rank(a) - rank(b) || byBytes(a.id, b.id))));
    }
  }
  return out;
}

function listMutations(taskDir: string, cellId: string): Array<{ name: string; path: string }> {
  const dir = join(taskDir, 'mutations');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
  if (!files.length) throw new RunnerError('HE-SCRIPT-001', `cell ${cellId}: ${dir} has no mutation scripts; fix: one mutations/<predicate-id>.json per predicate (docs/tasks.md)`);
  return files.map((f) => ({ name: `mut-${basename(f, '.json')}`, path: join(dir, f) }));
}

/** internal-task: one WARN line per dev cell that names a v0.3 task set, pointing at v0.3.1 (the same tasks with fixed excuse
 *  checks). Printed beside the plan rather than in it, so renderPlan's output for existing manifests is unchanged. */
export function staleTaskSetWarnings(cells: Array<Pick<Cell, 'id' | 'slice' | 'split' | 'task_set'>>): string[] {
  return cells.filter((c) => c.slice === 'multiuser' && c.split === 'dev' && /^v0\.3(\/|$)/.test(taskSetName(c)))
    .map((c) => `WARN: cell ${c.id} names task set ${taskSetName(c)}, whose not_retracted and not_distractor checks fail some correct replies; use ${taskSetName(c).replace(/^v0\.3/, 'v0.3.1')}, the same tasks with fixed checks (tasks/multiuser/v0.3.1/README.md)`);
}

export function renderPlan(m: Manifest): string {
  const lines = [`RUN: ${m.run_id} trials=${m.trials.length} cells=${m.cells.length} ceiling_usd=${m.cost_ceiling_usd} cap_usd=${m.spend_cap_usd} trial_hours_at_cap=${m.trial_hours_at_cap}`];
  for (const c of m.cells) {
    const mine = m.trials.filter((t) => t.cell === c.id);
    const turns = mine.reduce((a, t) => a + (t.turns ?? 0), 0);
    lines.push(`CELL: ${c.id} harness=${c.harness} mode=${c.harness_mode ?? 'docker'}${c.script ? ` script=${c.script}` : ''} model=${c.model} slice=${c.slice} split=${c.split}${c.slice === 'multiuser' ? ` task_set=${taskSetName(c)}` : ''}${c.session_scope ? ` session_scope=${c.session_scope}` : ''}${c.utility_models ? ` utility_models=${c.utility_models.join(',')}` : ''}${c.config ? ` config=${c.config}` : ''}${c.network ? ` network=${c.network}` : ''}${c.ablation ? ` ablation=${c.ablation.layers.join(',') || 'none'} map=${c.ablation.map} map_sha256=${c.ablation.map_sha256.slice(0, 12)}` : ''}${c.log_sections ? ' log_sections' : ''}${c.install ? ` install_arm=${c.install.arm} tag=${c.install.tag} commit=${c.install.commit.slice(0, 12)} seed=${c.install.seed}${c.install.paste_sha256 ? ` paste_sha256=${c.install.paste_sha256.slice(0, 12)}` : ''}` : ''} reps=${c.repetitions} trials=${mine.length}${turns ? ` turns=${turns}` : ''} ceiling_usd=${m.per_cell_ceiling_usd[c.id]}${c.gbrain ? ` gbrain=${gbrainLabel(c.gbrain)}${c.gbrain.brain ? ` brain=${c.gbrain.brain}` : ''}${c.gbrain.scope ? ` scope=${c.gbrain.scope}` : ''}${c.gbrain.ingest ? ` ingest=${c.gbrain.ingest}` : ''}${c.gbrain.access ? ` access=${c.gbrain.access}` : ''}${c.gbrain.channel_remember ? ` channel_remember=${c.gbrain.channel_remember}` : ''}${c.gbrain.serves ? ` serves=${c.gbrain.serves}` : ''}${c.gbrain.labels ? ` labels=${c.gbrain.labels}` : ''}${c.gbrain.llm === 'proxy' ? ` llm=proxy extraction_model=${c.gbrain.extraction_model}${c.gbrain.extraction_pin ? ' pinned' : ''}${c.gbrain.llm_models?.length ? ` llm_models=${c.gbrain.llm_models.join(',')}` : ''}` : ''}` : ''}${c.preamble ? ` preamble=${c.preamble}` : ''}${c.notes ? ' notes' : ''}`);
  }
  for (const c of m.cells) {
    if (c.gbrain?.brain === 'company' && c.preamble !== 'tasks/multiuser/_shared/preamble.gbrain-company.md') lines.push(`WARN: cell ${c.id} serves the company brain with preamble ${c.preamble ?? 'tasks/multiuser/_shared/preamble.md'}, not the company one (tasks/multiuser/_shared/preamble.gbrain-company.md); intended only for a none-style arm on the company brain`);
  }
  // One GBRAIN line per distinct configuration (surface/install/embeddings), naming what each means.
  // A QM memory-provider cell gets its own line, since gbrain reaches it through MEMORY_PROVIDER_CONFIG and not MCP registration.
  const configs = new Map<string, Cell[]>();
  const key = (c: Cell) => `${gbrainLabel(c.gbrain!)}${isQmMemoryProvider(c) ? ' memory-provider' : ''}`;
  for (const c of m.cells) if (c.gbrain) configs.set(key(c), [...(configs.get(key(c)) ?? []), c]);
  for (const cs of configs.values()) {
    const label = gbrainLabel(cs[0]!.gbrain!);
    const g = resolveGbrain(cs[0]!.gbrain!);
    const pin = JSON.parse(readFileSync(join('gbrain', 'pin.json'), 'utf8')) as { gbrain: { commit: string }; surfaces: { starter: { tools: number } } };
    const starterTools = m.gbrain_surface_tools?.starter ?? (!m.gbrain_commit || m.gbrain_commit === pin.gbrain.commit ? pin.surfaces.starter.tools : undefined);
    const words = [
      g.surface === 'verbs' ? 'the 7 memory verbs (page search is recall)' : starterTools === undefined ? `the starter surface of gbrain ${m.gbrain_commit!.slice(0, 8)} (no tool count: gbrain_surface_tools names none and gbrain/pin.json pins another commit)` : `the ${starterTools}-tool starter surface`,
      isQmMemoryProvider(cs[0]!) ? "QM's memory provider only (MEMORY_PROVIDER_CONFIG: the per-turn recall in personal scope and the model's searches through QM's memory tool, both whole-brain whatever the cell's scope), no gbrain MCP server registered" : g.install === 'gbrain-docs' ? "gbrain's documented install applied in the harness container from the image's bundle" : g.install === 'gbrain-installer' ? "gbrain's own installer (gbrain setup <harness> --instructions-only) applied in the harness container from the image's bundle" : 'MCP registration only',
      g.embeddings === 'off' ? 'keyword-only, no model call' : `query embeddings ${g.embeddings} through the metering proxy, metered per trial (allowance ${embeddingAllowanceUsd(cs[0]!.gbrain).toFixed(4)} per trial in the ceiling)`,
    ];
    lines.push(`GBRAIN: cells ${cs.map((c) => c.id).join(', ')} run with a gbrain sidecar per trial (image ${DEFAULT_GBRAIN_IMAGE} unless --gbrain-image; ${label}: ${words.join('; ')}; docs/gbrain-arm.md)`);
  }
  if (m.order) lines.push(`ORDER: ${m.order.kind} seed=${m.order.seed}: trials run repetition by repetition, tasks in a seeded order and each task's cells in a seeded order${m.order.blocks ? ', block by block' : ''}; --resume and --cells keep it`);
  for (const [i, b] of (m.order?.blocks ?? []).entries()) lines.push(`ORDER-BLOCK: ${i + 1} ${b.name} trials=${m.trials.filter((t) => b.cells.includes(t.cell)).length} cells=${b.cells.join(',')}${b.first ? ` first=${b.first.length} tasks` : ''}`);
  for (const c of m.cells.filter(isQmMemoryProvider)) {
    const block = memoryProviderWiring({ mcpUrl: '<world /gbrain tap>', actor: '<the bot>', secret: '<per trial>' }).provider;
    const { clients, tokens, ...tap } = block;
    lines.push(`QM-PROVIDER: cell ${c.id}: MEMORY_PROVIDER_CONFIG ${JSON.stringify(providerConfig('<world /gbrain tap, as core reaches it>'))}; core gets ${CLIENT_ID_ENV} ${Object.keys(clients).join(', ')} and ${CLIENT_SECRET_ENV} (per trial, never written); tap provider block ${JSON.stringify(tap)}, the OAuth client acting as the bot and its issued tokens; adapter env without HE_GBRAIN_MCP_URL, so no gbrain MCP server is registered`);
  }
  if (m.cost_ceiling_usd > m.spend_cap_usd) lines.push(`WARN: HE-BUDGET-003 cost ceiling ${m.cost_ceiling_usd} exceeds the preregistered cap ${m.spend_cap_usd}; cells past the cap stop incomplete in drop order`);
  return lines.join('\n');
}

/**
 * Returns true if a manifest belongs to a sealed run, replication, or any registered benchmark
 * preregistration under docs/benchmarks/ (matched by prereg_sha256 or run_id).
 */
export function isCountedOrSealedManifest(manifest: Pick<Manifest, 'run_id' | 'prereg_sha256' | 'sealed' | 'replication_of'>, repoRoot = '.'): boolean {
  if (manifest.sealed || manifest.replication_of) return true;
  const benchDir = join(repoRoot, 'docs', 'benchmarks');
  const regFile = join(benchDir, 'preregistrations.json');
  const regDir = join(benchDir, 'preregistrations.d');
  // Fail closed when the preregistration registry is absent or unreadable so missing metadata never enables mocks.
  if (!existsSync(benchDir) || !existsSync(regFile) || !existsSync(regDir)) return true;
  const checkJsonFile = (filePath: string): boolean => {
    try {
      const raw = readFileSync(filePath);
      if (manifest.prereg_sha256 && sha256Of(raw) === manifest.prereg_sha256) return true;
      const parsed = JSON.parse(raw.toString('utf8')) as { run_id?: unknown };
      return typeof parsed.run_id === 'string' && parsed.run_id === manifest.run_id;
    } catch {
      return false;
    }
  };
  try {
    const regFiles = [
      regFile,
      ...readdirSync(regDir).filter((f) => f.endsWith('.json')).map((f) => join(regDir, f)),
    ];
    for (const rf of regFiles) {
      const doc = JSON.parse(readFileSync(rf, 'utf8')) as {
        experiments?: Array<{ id?: unknown; preregistration?: unknown; prereg_json?: unknown }>;
      };
      for (const exp of doc.experiments ?? []) {
        if (typeof exp.id === 'string' && exp.id === manifest.run_id) return true;
        for (const rel of [exp.preregistration, exp.prereg_json]) {
          if (typeof rel === 'string' && rel.endsWith('.json') && checkJsonFile(join(repoRoot, rel))) return true;
        }
      }
    }
  } catch {
    return true;
  }
  // Also scan committed JSON files under docs/benchmarks/<exp>/ (including rerun-*.json, design.json, prereg*.json, results/step2/*.json).
  const walk = (dir: string, depth: number): boolean => {
    if (depth > 3) return false;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    for (const name of names) {
      if (name === 'preregistrations.d' || name === 'turns' || name === 'trials' || name === 'shards' || name === 'jobs') continue;
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        if (walk(full, depth + 1)) return true;
      } else if (name.endsWith('.json') && st.size <= 512 * 1024 && checkJsonFile(full)) {
        return true;
      }
    }
    return false;
  };
  return walk(benchDir, 0);
}

export function loadManifest(path: string | undefined): { manifest: Manifest; path: string } {
  if (!path || !existsSync(path)) throw new RunnerError('HE-RUN-002', 'missing or absent --manifest <results/<run-id>/manifest.json>');
  return { manifest: readJsonFile<Manifest>(path), path };
}

/** The terminal lines a sealed plan, dry-run, preflight or run may print (runner/heldout/guard.ts): the plan's run, cell
 *  and gbrain lines, the opening and preflight lines, run-level counts and progress counts. Trial and turn lines, which
 *  name tasks, channels and grades, go to the log file only. */
const SEALED_RUN_ALLOW = [/^(RUN|CELL|GBRAIN|HELDOUT|SEALED|MANIFEST|PREFLIGHT|ADAPTER|PROVENANCE|ORDER|SLOT): /, /^WARN: (HE-BUDGET-003|HE-PROXY-001|cell \S+ serves)/, /^run \S+: \d+ trials (to run|recorded)/, /^metering proxy on port/, /^progress: \d+ of \d+ trials/];

function installSealedGuard(sealed: SealedContext, logFile: string, label: string): void {
  sealedGuard({ root: sealed.root, set: sealed.set, repoRoot: process.cwd(), preregJson: sealed.receipt.prereg_json, logFile: resolve(logFile), allow: SEALED_RUN_ALLOW, label: `runner/run.ts ${label}` });
}

/** The run's log callback under a sealed root: every line to the guarded log, plus a count line after each trial. */
function sealedProgress(): (line: string) => void {
  let total = 0, done = 0;
  return (line) => {
    console.log(line);
    const start = /^run \S+: (\d+) trials to run/.exec(line);
    if (start) total = Number(start[1]);
    if (/^trial \S+: termination=/.test(line)) console.log(`progress: ${++done} of ${total} trials this invocation`);
  };
}

/** preflight and run: the sealed context of a manifest planned sealed (the flags must name the same opening), or undefined. */
function sealedContextFor(m: Manifest, flag: (name: string) => string | undefined, runDir: string): SealedContext | undefined {
  if (!m.sealed) {
    if (flag('--sealed-root') || flag('--opening-receipt')) console.log('SEALED: this manifest was not planned with a sealed root; --sealed-root and --opening-receipt are ignored');
    return undefined;
  }
  if (insideGitTree(resolve(runDir))) throw new RunnerError('HE-SEALED-002', `--manifest ${runDir} is inside a git work tree; a sealed run writes its raw results and custody logs beside the manifest, and they stay outside every checkout until release`);
  return openSealedContext({ sealedRoot: flag('--sealed-root'), receiptPath: flag('--opening-receipt'), set: m.sealed.set, runId: m.run_id, preregSha: m.prereg_sha256, candidate: m.sealed.receipt.candidate_sha256, label: m.sealed.receipt.label, expectReceipt: m.sealed.receipt });
}

const RUNNER_VALUE_FLAGS = new Set([
  '--prereg', '--replication-of', '--cells', '--reps', '--run-id', '--sealed-root', '--opening-receipt', '--out',
  '--manifest', '--image', '--gbrain-image', '--gbrain-commit', '--ledger', '--sandbox-repo', '--cutoff-commit',
  '--cutoff-timestamp', '--pinned-clock', '--docker-network', '--harness-mode', '--harness-env', '--capture-upstream',
  '--capture-dns', '--task-half', '--adapter', '--lease-usd', '--max-output-tokens', '--preamble', '--ready-timeout-s',
  '--turn-grace-s', '--api-preflight-url',
]);
const RUNNER_BOOL_FLAGS = new Set([
  '--sandbox-hygiene', '--check-egress', '--cursor-offline', '--resume', '--no-lease-grow', '--stop-on-cap', '--charge-refusals', '--new-lease', '--uncounted-mock-preflight',
]);

export function parseRunnerFlags(rest: string[], strict = false): {
  flag: (name: string) => string | undefined;
  has: (name: string) => boolean;
  all: (name: string) => string[];
} {
  const isKnownFlag = (tok: string): boolean => {
    if (tok === '--' || RUNNER_VALUE_FLAGS.has(tok) || RUNNER_BOOL_FLAGS.has(tok)) return true;
    const eq = tok.indexOf('=');
    return eq > 0 && RUNNER_VALUE_FLAGS.has(tok.slice(0, eq));
  };
  const present = new Set<string>();
  const single = new Map<string, string | undefined>();
  const multi = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === '--') break;
    const eq = tok.indexOf('=');
    if (eq > 0 && RUNNER_VALUE_FLAGS.has(tok.slice(0, eq))) {
      const name = tok.slice(0, eq);
      const val = tok.slice(eq + 1);
      present.add(name);
      if (!single.has(name)) single.set(name, val);
      const list = multi.get(name) ?? [];
      list.push(val);
      multi.set(name, list);
      continue;
    }
    if (RUNNER_VALUE_FLAGS.has(tok)) {
      present.add(tok);
      const val = rest[++i];
      if (strict && (val === undefined || isKnownFlag(val))) throw new RunnerError('HE-RUN-002', `${tok} requires a value`);
      if (!single.has(tok)) single.set(tok, val);
      if (val !== undefined) {
        const list = multi.get(tok) ?? [];
        list.push(val);
        multi.set(tok, list);
      }
      continue;
    }
    if (RUNNER_BOOL_FLAGS.has(tok)) {
      present.add(tok);
      continue;
    }
    if (strict) throw new RunnerError('HE-RUN-002', `unexpected argument at position ${i + 1}`);
  }
  return {
    flag: (name) => single.get(name),
    has: (name) => present.has(name),
    all: (name) => multi.get(name) ?? [],
  };
}

async function main(argv: string[]): Promise<number> {
  const cursorKey = takeCursorKey();
  const [cmd, ...rest] = argv;
  const { flag, has, all } = parseRunnerFlags(rest, cmd === 'run');
  if (cmd === 'plan' || cmd === 'dry-run') {
    const path = flag('--prereg');
    const of = flag('--replication-of');
    if (has('--replication-of')) {
      if (has('--prereg')) throw new RunnerError('HE-REPL-001', '--prereg and --replication-of were both given; a replication plans from the registered prereg.json of the run it names. fix: drop --prereg');
      if (!of || of.startsWith('--')) throw new RunnerError('HE-REPL-001', '--replication-of needs the run id of a registered run; fix: --replication-of <run id> --cells <id,id> --reps <n> --run-id <new id>');
    } else {
      const stray = ['--cells', '--reps', '--run-id'].filter(has);
      if (stray.length) throw new RunnerError('HE-REPL-001', `${stray.join(', ')} ${stray.length > 1 ? 'belong' : 'belongs'} to --replication-of; plan otherwise runs every cell of --prereg as preregistered. fix: add --replication-of <run id>, or drop ${stray.join(', ')}`);
      if (!path) throw new RunnerError('HE-RUN-002', 'missing --prereg <file>');
    }
    const replication = of ? planReplication({ root: process.cwd(), of, cells: flag('--cells'), reps: flag('--reps'), runId: flag('--run-id'), load: loadPrereg }) : undefined;
    const { prereg, sha256 } = replication ?? loadPrereg(path!);
    const heldout = replication ? replication.lines : checkPlan(prereg, sha256, process.cwd());
    const sealedSets = sealedSetsOf(prereg.cells);
    if (sealedSets.length > 1) throw new RunnerError('HE-SEALED-001', `run ${prereg.run_id} runs held-out cells of more than one sealed set (${sealedSets.join(', ')}); one run opens one set`);
    const sealed = sealedSets.length ? openSealedContext({ sealedRoot: flag('--sealed-root'), receiptPath: flag('--opening-receipt'), set: sealedSets[0]!, runId: prereg.run_id, preregSha: sha256, candidate: prereg.heldout?.candidate_sha256, label: prereg.heldout?.label }) : undefined;
    if (!sealed && (flag('--sealed-root') || flag('--opening-receipt'))) console.log('SEALED: no held-out cell of a sealed set in this preregistration; --sealed-root and --opening-receipt are ignored');
    const planOut = resolve(flag('--out') ?? join('results', prereg.run_id));
    if (sealed && cmd === 'plan' && insideGitTree(planOut)) throw new RunnerError('HE-SEALED-002', `--out ${planOut} is inside a git work tree; a sealed run's raw results stay outside every checkout until release (pass --out <a directory outside the checkout>)`);
    // The guard goes up before buildManifest reads the sealed task tree, so a refusal that names a task path is redacted too.
    if (sealed) installSealedGuard(sealed, cmd === 'plan' ? join(planOut, 'sealed-console.log') : join(sealed.root, 'logs', 'dry-run.log'), cmd);
    const manifest = buildManifest(prereg, sha256, undefined, sealed ? { sealedRoot: sealed.root, sealedSet: sealed.set } : {});
    if (sealed) manifest.sealed = { set: sealed.set, receipt_sha256: sealed.receipt_sha256, receipt: sealed.receipt };
    if (replication) manifest.replication_of = replication.replication_of;
    console.log(renderPlan(manifest));
    for (const line of staleTaskSetWarnings(manifest.cells)) console.log(line);
    for (const line of heldout) console.log(line);
    if (sealed) console.log(`SEALED: set ${sealed.set} opened for run ${prereg.run_id} (receipt ${sealed.receipt_sha256.slice(0, 12)}, bundle ${sealed.receipt.bundle_sha256.slice(0, 12)}, tree ${sealed.receipt.tree_sha256.slice(0, 12)}, world ${String(sealed.receipt.world_sha256).slice(0, 12)}); sealed cells read the root, task paths are stored relative to it`);
    if (cmd === 'plan') {
      const out = flag('--out') ?? join('results', prereg.run_id);
      mkdirSync(out, { recursive: true });
      const file = join(out, 'manifest.json');
      if (existsSync(file)) throw new RunnerError('HE-RUN-003', `${file} exists; a run id is used once. fix: choose a new run_id or remove the directory if nothing ran`);
      writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
      console.log(`MANIFEST: ${file}`);
    }
    return 0;
  }
  if (cmd === 'preflight') {
    const { manifest: loaded } = loadManifest(flag('--manifest'));
    const runDir = dirname(flag('--manifest')!);
    // --cells scopes the checks to one shard's cells (its harness images, its gbrain configurations); the ladder's shards
    // each built only their own images and failed the whole-manifest preflight on the other harness's image (HE-ADAPTER-005).
    const scope = flag('--cells')?.split(',').map((s) => s.trim()).filter(Boolean);
    if (scope) {
      const known = new Set(loaded.cells.map((c) => c.id));
      const unknown = scope.filter((id) => !known.has(id));
      if (unknown.length) throw new RunnerError('HE-RUN-002', `--cells names ${unknown.join(', ')}, not in the manifest; the cells are ${[...known].join(', ')}`);
    }
    const m = scope ? { ...loaded, cells: loaded.cells.filter((c) => scope.includes(c.id)), trials: loaded.trials.filter((t) => scope.includes(t.cell)) } : loaded;
    if (scope) console.log(`PREFLIGHT: scope --cells ${scope.join(',')} (${m.trials.length} of ${loaded.trials.length} trials)`);
    const sealed = sealedContextFor(loaded, flag, runDir);
    if (sealed) installSealedGuard(sealed, join(runDir, 'sealed-console.log'), 'preflight');
    if (sealed) console.log(`SEALED: root and receipt match the manifest's opening (set ${sealed.set}, receipt ${sealed.receipt_sha256.slice(0, 12)}); the world probe reads ${sealedBrain(sealed) ? `world ${String(sealed.receipt.world_sha256).slice(0, 12)}` : 'the public world (a repo set has none)'}`);
    const { enforceSelftestGate, enforceApiPreflightGate } = await import('./preflight/gates.ts');
    await enforceSelftestGate({ outPath: join(runDir, 'preflight-selftest.json'), log: (line) => console.log(line) });
    const missing = m.cells.filter(c => c.harness !== 'scripted' && !existsSync(join('harnesses', c.harness, 'pin.json'))).map(c => c.harness);
    if (missing.length) throw new RunnerError('HE-PIN-001', `no harnesses/<name>/pin.json for: ${[...new Set(missing)].join(', ')}; fix: add the pin before any cell runs`);
    for (const c of m.cells) { checkZeroConfig(c); checkCursorCell(c); }
    // gbrain first-wow: every image a cell's trials run is present before the first trial (runner/trial/first-wow*.ts): the arm's
    // image, and on QM the sandbox base (first-wow-qm.ts SANDBOX_BASE) and, in qm-native, the Claude Code gbrain image as brain host.
    for (const c of m.cells.filter((c) => c.first_wow)) {
      const fw = c.first_wow!;
      const build = `bash harnesses/_first-wow/build.sh ${fw.gbrain_commit} ${fw.gbrain_version}`;
      const needed: Array<[string, string]> = [[firstWowImage(c as Cell & { first_wow: FirstWowCellConfig }), fw.arm === 'plain' || c.harness === 'qm' ? `docker build -q -t harness-eval/${c.harness}:dev harnesses/${c.harness}` : `${build} ${c.harness}`]];
      if (c.harness === 'qm') needed.push(['harness-eval/qm-sandbox:dev', 'docker build -q -f harnesses/qm/Dockerfile.sandbox -t harness-eval/qm-sandbox:dev harnesses/qm']);
      if (fw.arm === 'qm-native') needed.push([brainHostImage(fw.gbrain_commit!), `${build} claude-code`]);
      // C2 correction cells run session 2 in the other harness's gbrain image (runner/trial/c2-rules.ts); a shard builds it only
      // when it also holds a cell of that harness, so a missing one stops the shard here.
      if (fw.task === 'correction') needed.push([secondImageFor(c as Cell & { first_wow: FirstWowCellConfig }), `${build} ${otherHarness(c.harness)}`]);
      for (const [image, fix] of needed) if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status !== 0) throw new RunnerError('HE-ADAPTER-005', `cell ${c.id}: image ${image}, which its first-wow trials run, is absent, so the shard would fail at its first trial; fix: ${fix} (scripts/run-shard.sh builds it)`);
      console.log(`FIRSTWOW: cell ${c.id} (${fw.arm}) images ${needed.map(([i]) => i).join(', ')} present`);
    }
    const cursorCells = m.cells.filter(isCursorCell);
    if (cursorCells.length) console.log(`CURSOR: cells ${cursorCells.map((c) => c.id).join(', ')} call Cursor's backend through the egress allowlist, with no metering proxy; CURSOR_API_KEY is ${cursorKey ? 'set' : 'not set (run refuses them without it, except with --cursor-offline)'}`);
    if (m.cells.some((c) => c.harness_mode !== 'scripted' && !isCursorCell(c))) for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) if (!process.env[k]) console.log(`WARN: HE-PROXY-001 ${k} is not set in this shell; the metering proxy needs it, harness containers never do`);
    requireRoutedCells(m.cells.filter((c) => c.harness_mode !== 'scripted'));
    // A harness image built before an adapter edit silently runs the old adapter; compare the image's adapter with the checkout.
    const dockerCells = m.cells.filter((c) => c.harness !== 'scripted' && (c.harness_mode ?? 'docker') === 'docker' && !existsSync(join('harnesses', c.harness, 'compose.yaml')));
    // internal-task (H10): a harness with harnesses/<name>/provenance.json is compared file by file, and the digests and image ids go
    // to preflight-provenance.json beside the manifest (merge-shards keeps it per shard) as receipts.
    const receipts: Record<string, unknown> = {};
    // Each harness is checked in every image its cells run in: skill-arm cells run in their arm image (runner/trial/set-t.ts).
    const pairs = [...new Set(dockerCells.map((c) => c.harness + '\t' + (flag('--image') ?? skillArmImage(c) ?? `harness-eval/${c.harness.replace(/^_/, '')}:dev`)))].map((p) => p.split('\t') as [string, string]);
    for (const [harness, image] of pairs) {
      const { adapterProvenance, harnessProvenance, readProvenanceManifest } = await import('./trial/provenance.ts');
      if (!readProvenanceManifest(harness)) {
        const p = await adapterProvenance(harness, image);
      console.log(`ADAPTER: ${harness} image ${image} (${p.image_id.slice(0, 19)}) carries adapter.sh ${p.image_sha256.slice(0, 12)}, the checkout's is ${p.checkout_sha256.slice(0, 12)}: match${p.files ? `; ${Object.keys(p.files).length} more files (zero.ts, pin.json, Dockerfile, config/) match` : ''}`);
        continue;
      }
      const p = await harnessProvenance(harness, image);
      receipts[pairs.filter(([h]) => h === harness).length > 1 ? `${harness} ${image}` : harness] = p;
      console.log(`PROVENANCE: ${harness} image ${image} (${p.image_id.slice(0, 19)}) carries all ${p.files.length} files of harnesses/${harness}/provenance.json at the checkout's sha256; manifest digest ${p.digest}`);
    }
    // Skills-at-scale: a cell scores against its catalog file, so its image must carry that same catalog (build-kit.ts labels it).
    const { SAS_CONFIGS } = await import('../scripts/skills-at-scale/arm.ts');
    const { CATALOG_LABEL, imageCatalogProblem } = await import('../scripts/skills-at-scale/build-kit.ts');
    for (const c of dockerCells.filter((c) => imageCatalogOf(c, loaded.cells) && SAS_CONFIGS.some((s) => c.config?.startsWith(s)))) {
      const image = flag('--image') ?? skillArmImage(c) ?? `harness-eval/${c.harness}:dev`;
      const label = (spawnSync('docker', ['image', 'inspect', '-f', `{{index .Config.Labels "${CATALOG_LABEL}"}}`, image], { encoding: 'utf8' }).stdout ?? '').trim().replace(/^<no value>$/, '');
      const problem = imageCatalogProblem(image, label, imageCatalogOf(c, loaded.cells)!);
      if (problem) throw new RunnerError('HE-ADAPTER-005', `cell ${c.id}: ${problem}`);
      console.log(`CATALOG: cell ${c.id} image ${image} carries the cell's catalog ${label.slice(0, 12)}`);
    }
    if (Object.keys(receipts).length) writeFileSync(join(runDir, 'preflight-provenance.json'), JSON.stringify({ run_id: m.run_id, checked_at: new Date().toISOString(), harnesses: receipts }, null, 1) + '\n');
    // internal-task (H10): a slot route's bundle passes the host-side check (scripts/routes/slot-check.ts), and the byte copy the image
    // builds from, harnesses/<harness>/routes/slots/<id>/, has the same bundle_sha256 (HE-ADAPTER-007).
    const { cellRoute } = await import('./trial/routes.ts');
    const slotCells = m.cells.map((c) => ({ c, r: cellRoute(c) })).filter((x) => x.r?.slot);
    for (const { c, r } of slotCells) {
      const { checkSlot, bundleSha256 } = await import('../scripts/routes/slot-check.ts');
      let slot: { bundle_sha256: string; skill_name: string };
      try { slot = checkSlot(join('harnesses', 'routes', 'slots', r!.slot!)); }
      catch (e) { throw new RunnerError('HE-ADAPTER-007', `cell ${c.id}: ${(e as Error).message.replace(/^HE-ADAPTER-007 /, '')}`); }
      const copy = join('harnesses', c.harness, 'routes', 'slots', r!.slot!);
      const copySha = existsSync(copy) ? bundleSha256(copy) : null;
      if (copySha !== slot.bundle_sha256) throw new RunnerError('HE-ADAPTER-007', `cell ${c.id}: ${copy} ${copySha ? `has bundle_sha256 ${copySha.slice(0, 12)}, not the bundle's ${slot.bundle_sha256.slice(0, 12)}` : 'does not exist'}; fix: byte-copy harnesses/routes/slots/${r!.slot} there (harnesses/routes/README.md, "Skill-route slots") and rebuild the image`);
      console.log(`SLOT: cell ${c.id} slot ${r!.slot} (skill ${slot.skill_name}) passes slot-check, and ${copy} matches bundle_sha256 ${slot.bundle_sha256.slice(0, 12)}`);
    }
    for (const c of m.cells.filter((c) => setWorldPath(c))) console.log(`WORLD: cell ${c.id} (task set ${taskSetName(c)}, dev) reads the set world ${setWorldPath(c)} (${sha256Of(readFileSync(setWorldPath(c)!)).slice(0, 12)}) as its trial and grading world`);
    const isCountedOrSealed = isCountedOrSealedManifest(m);
    const runLedger = flag('--ledger') ?? join(runDir, 'ledger.sqlite');
    let apiPreflightChecked = false;
    const runApiPreflightOnce = async () => {
      if (apiPreflightChecked) return;
      await enforceApiPreflightGate({
        manifest: m,
        skipReason: flag('--harness-mode') === 'scripted' ? 'scripted_mode' : undefined,
        baseUrlSpecs: all('--api-preflight-url'),
        allowMockBaseUrls: has('--uncounted-mock-preflight') && !isCountedOrSealed,
        allowEnvMockBaseUrls: false,
        outPath: join(runDir, 'preflight-api.json'),
        ledgerPath: join(runDir, 'preflight-api-ledger.sqlite'),
        checkBudgetLedgerPath: runLedger,
        checkBudgetRunId: m.run_id,
        leaseBudgetUsd: m.spend_cap_usd,
        initialHeadroomUsd: 0.25,
        log: (line) => console.log(line),
      });
      apiPreflightChecked = true;
    };
    const gbrainCells = m.cells.filter((c) => c.gbrain);
    if (gbrainCells.length) {
      const setWorld = gbrainSetWorld(gbrainCells);
      const brain = sealedBrain(sealed);
      const image = flag('--gbrain-image') ?? setWorld?.image ?? (brain ? sealedImageTag(brain.receipt) : DEFAULT_GBRAIN_IMAGE);
      const { gbrainImagePresent, gbrainImageCommit, gbrainImageInputs, gbrainImageTarget, keylessImageProblem, imageCommitProblem, preregCommitProblem, installerHookProblem, probeGbrainImage, exportInstallView } = await import('./trial/gbrain.ts');
      if (!gbrainImagePresent(image)) throw new RunnerError('HE-GBRAIN-002', `gbrain sidecar image ${image} is not present for cells ${gbrainCells.map((c) => c.id).join(', ')}; fix: scripts/build-gbrain-image.sh ${setWorld ? `--world ${setWorld.path}` : brain ? '--sealed-root <the sealed root>' : `--tag ${image}`}`);
      // A trimmed keyword-keyless image is only for keyless scripts/gbrain-check.ts; refuse it before probing or spending.
      const keylessProblem = keylessImageProblem({ image, builtTarget: gbrainImageTarget(image), mode: 'runner preflight / full evaluations' });
      if (keylessProblem) throw new RunnerError('HE-GBRAIN-002', keylessProblem);
      // A sealed run needs the image built from its root; a run with no sealed root refuses an image built from one.
      const inputs = gbrainImageInputs(image);
      // internal-task v0.4: cells of a set with its own world need the image built from that world and its dev corpus pages.
      const worldProblem = setWorldImageProblem(image, inputs, setWorld);
      if (worldProblem) throw new RunnerError('HE-GBRAIN-002', worldProblem);
      if (setWorld) console.log(`WORLD: gbrain image ${image} was built from the set world ${setWorld.sha256.slice(0, 12)} and its dev corpus ${setWorld.corpus_sha256.slice(0, 12)}`);
      const imageProblem = setWorld ? null : brain ? sealedImageProblem(image, inputs, brain.receipt) : publicImageProblem(image, inputs);
      if (imageProblem) throw new RunnerError('HE-SEALED-005', imageProblem);
      if (brain && !setWorld) console.log(`SEALED: gbrain image ${image} was built from the sealed world ${String(brain.receipt.world_sha256).slice(0, 12)} and corpus ${String(brain.receipt.heldout_corpus_sha256).slice(0, 12)}`);
      const pin = JSON.parse(readFileSync(join('gbrain', 'pin.json'), 'utf8')) as { gbrain: { commit: string }; surfaces: Record<string, { tools: number }>; embeddings: { model: string }; install?: { installer?: { turn_hook_expected?: boolean } } };
      // The image records the gbrain commit it was built from (/opt/sidecar/image.json); a counted run's cells, the told cells
      // with no install view included, run the pinned commit or not at all, and the run log says which.
      // scripts/gbrain-check.ts checks a candidate commit and passes it as --gbrain-commit; a counted run passes nothing and gets the pin.
      // internal-task: a preregistration that names gbrain_commit runs that commit in place of the pin, and any other image is HE-GBRAIN-016.
      const built = gbrainImageCommit(image);
      if (loaded.gbrain_commit) {
        const preregProblem = preregCommitProblem({ image, built, prereg: loaded.gbrain_commit, flag: flag('--gbrain-commit') });
        if (preregProblem) throw new RunnerError('HE-GBRAIN-016', preregProblem);
      } else {
        const commitProblem = imageCommitProblem({ image, built, pin: pin.gbrain.commit, flag: flag('--gbrain-commit') });
        if (commitProblem) throw new RunnerError('HE-GBRAIN-002', commitProblem);
      }
      console.log(`GBRAIN: image ${image} records gbrain ${built}${loaded.gbrain_commit ? ", the preregistration's gbrain_commit" : flag('--gbrain-commit') ? ' (--gbrain-commit)' : ', the pinned commit'}`);
      // One probe per distinct keyword configuration (surface, brain, split): the image serves /health and lists the pinned tool count.
      for (const { label, surface, split, cells: cs } of keywordProbes(gbrainCells)) {
        const probe = await probeGbrainImage(image, join(runDir, `preflight-gbrain-${surface}${split === 'dev' ? '' : `-${split}`}`), { surface, split });
        const stated = loaded.gbrain_surface_tools?.[surface];
        const pinned = stated ?? pin.surfaces[surface]?.tools;
        const source = stated ? "the preregistration's gbrain_surface_tools states" : 'gbrain/pin.json pins';
        if (probe.tools.length !== pinned) throw new RunnerError('HE-GBRAIN-002', `image ${image} lists ${probe.tools.length} tools on the ${surface} surface of the ${split} brain, ${source} ${pinned}; fix: rebuild the image at the pinned commit, or re-pin after a deliberate gbrain change`);
        console.log(`GBRAIN: image ${image} id=${probe.image_id} serves /health (gbrain ${probe.version ?? 'unknown'}, ready in ${probe.ready_ms} ms), ${probe.tools.length} tools on ${surface} (${stated ? 'stated' : 'pin'} ${pinned}) for cells ${cs.map((c) => c.id).join(', ')} (${label})`);
      }
      // Each distinct embedded configuration is probed through the metering proxy under a small lease of its own:
      // one search must produce a forwarded /v1/embeddings line and no degraded stamp, else the semantic cells cannot run.
      const embeddedCells = gbrainCells.filter((c) => resolveGbrain(c.gbrain!).embeddings !== 'off');
      if (embeddedCells.length && flag('--harness-mode') !== 'scripted') {
        await runApiPreflightOnce();
        if (!process.env.OPENAI_API_KEY) throw new RunnerError('HE-PROXY-001', `cells ${embeddedCells.map((c) => c.id).join(', ')} have embeddings on and OPENAI_API_KEY is not set in this shell; the metering proxy needs it to forward the sidecar's embedding calls (the sidecar never sees it)`);
        const { RunProxy, isEmbeddingLine, trialToken } = await import('./trial/proxy.ts');
        const proxy = await RunProxy.start({ runId: `${m.run_id}-preflight`, runDir: join(runDir, 'preflight-proxy'), ledgerPath: flag('--ledger') ?? join(runDir, 'ledger.sqlite'), leaseUsd: 0.05, allowModels: [pin.embeddings.model], reachableFromContainers: true, newRun: true });
        try {
          for (const surface of [...new Set(embeddedCells.map((c) => resolveGbrain(c.gbrain!).surface))]) {
            const model = resolveGbrain(embeddedCells[0]!.gbrain!).embeddings as string;
            const key = `preflight-${surface}`;
            const preflightToken = trialToken(key);
            await proxy.bind('preflight', key, preflightToken);
            const probe = await probeGbrainImage(image, join(runDir, `preflight-gbrain-embedded-${surface}`), { surface, embeddings: model as 'openai:text-embedding-3-small', openaiBaseUrl: proxy.baseUrlFor('preflight', 'openai', true), proxyToken: preflightToken, searchQuery: 'renewal pricing discount' });
            await proxy.finalize(key);
            await proxy.unbind('preflight');
            const lines = proxy.usageLines(key).filter(isEmbeddingLine);
            const forwarded = lines.filter((l) => l.outcome === 'forwarded');
            const pinned = loaded.gbrain_surface_tools?.[surface] ?? pin.surfaces[surface]?.tools;
            if (probe.tools.length !== pinned) throw new RunnerError('HE-GBRAIN-002', `image ${image} lists ${probe.tools.length} tools on the ${surface} surface (embedded brain), ${loaded.gbrain_surface_tools?.[surface] ? "the preregistration's gbrain_surface_tools states" : 'gbrain/pin.json pins'} ${pinned}`);
            if (!forwarded.length || probe.search_degraded) throw new RunnerError('HE-GBRAIN-005', `the embedded ${surface} configuration (${model}) did not embed its probe query through the proxy: ${forwarded.length} forwarded /v1/embeddings line(s), ${lines.length - forwarded.length} refused or failed, degraded stamp ${probe.search_degraded ?? 'none'}; the semantic cells ${embeddedCells.map((c) => c.id).join(', ')} cannot run; fix: read ${join(runDir, 'preflight-proxy', 'proxy.log')} and the sidecar's serve.log under ${join(runDir, `preflight-gbrain-embedded-${surface}`)}`);
            console.log(`GBRAIN: embedded ${surface} (${model}) probe through the proxy: ${forwarded.length} /v1/embeddings line(s) forwarded (${forwarded.reduce((a, l) => a + (l.input_tokens ?? 0), 0)} tokens, ${forwarded.reduce((a, l) => a + (l.actual_usd ?? 0), 0).toFixed(6)}), search returned ${probe.search_slugs?.length ?? 0} page(s), no degraded stamp; lease ${m.run_id}-preflight`);
          }
        } finally {
          await proxy.stop();
          // The probe's lease is closed here so the run's own lease can open in the same ledger.
          const { closeRun } = await import('./ledger/budget-ledger.ts');
          closeRun(flag('--ledger') ?? join(runDir, 'ledger.sqlite'), `${m.run_id}-preflight`);
        }
      }
      // Every gbrain-docs and gbrain-installer cell's bundle view is exported from the image and verified before any trial mounts it.
      const docsViews = [...new Set(gbrainCells.map((c) => ({ c, install: resolveGbrain(c.gbrain!).install })).filter((x) => x.install !== 'mcp').map((x) => `${x.c.harness}|${x.c.split}|${x.install}`))];
      for (const v of docsViews) {
        const [harness, split, install] = v.split('|') as [string, 'dev' | 'heldout', 'gbrain-docs' | 'gbrain-installer'];
        const { installViewDir } = await import('./trial/trial.ts');
        const view = await exportInstallView(image, harness, split, installViewDir(runDir, harness, split, install), install);
        const hookProblem = installerHookProblem(view, pin, flag('--gbrain-commit'));
        if (hookProblem) throw new RunnerError('HE-GBRAIN-006', hookProblem);
        console.log(`GBRAIN: install bundle view ${view.harness}/${split} (${install}) exported and verified: ${view.files.length} files, ${view.skills} skills, view digest ${view.view_digest.slice(0, 12)}${view.context ? `, context ${view.context.kept_slugs.length} pages (${view.context.tokens ?? '?'} tokens)` : ''} (gbrain ${view.gbrain_commit.slice(0, 12)})`);
      }
      // A company brain is probed per split under the unscoped token and must list every page the build holds.
      // The member brain likewise, with its own page list, under member scope and live ingestion (its tokens checked).
      const companySplits = [...new Set(gbrainCells.filter((c) => c.gbrain!.brain === 'company').map((c) => c.split))];
      const memberSplits = [...new Set(gbrainCells.filter((c) => c.gbrain!.brain === 'member' && !c.gbrain!.access).map((c) => c.split))];
      // internal-task: an access-ruled member brain is checked by its own preflight below; its unscoped token reads only the public pages.
      const aclSplits = [...new Set(gbrainCells.filter((c) => c.gbrain!.access === 'rules').map((c) => c.split))];
      if (companySplits.length || memberSplits.length || aclSplits.length) {
        const { probeCompanyBrain, probeSourceGrants } = await import('./trial/gbrain.ts');
        const { companyPageList, memberPageList } = await import('../gbrain/build-brain.ts');
        const { worldAt, DEFAULT_WORLD_PATH } = await import('./trial/world.ts');
        const world = worldAt(setWorld?.path ?? (sealed ? sealed.worldPath : DEFAULT_WORLD_PATH));
        // internal-task (the access-rules rerun): before any trial, keyless, for each split an access-ruled cell runs on: (a) every member
        // token is bound to exactly its member and public-only to nobody, (b) the rules give every page the world's reader set, (c) a
        // probe under each token the tap presents returns nothing outside that reader set. Any miss is HE-GBRAIN-002.
        for (const split of aclSplits) {
          const { probeAccessRules, accessRulesProblems, writeAccessPreflight } = await import('./trial/gbrain.ts');
          const { memberSources, tokenMembers } = await import('../gbrain/build-brain.ts');
          const pages = memberPageList(world, split);
          const expected = { pages: pages.map((p) => ({ page_slug: p.page_slug, source: p.source, readers: p.readers })), sources: memberSources(world, split, pages).map((s) => ({ id: s.id, readers: s.readers })), token_members: tokenMembers(world, split).map((mm) => mm.id) };
          const dir = join(runDir, `preflight-gbrain-acl-${split}`);
          const evidence = await probeAccessRules(image, split, dir, expected);
          const { problems, summary } = accessRulesProblems(evidence, expected);
          const record = join(runDir, `access-preflight-${split}.json`);
          writeAccessPreflight(record, { split, image, ok: !problems.length, summary, problems, evidence }, dir);
          if (problems.length) throw new RunnerError('HE-GBRAIN-002', `access=rules: the access-ruled member brain for ${split} in ${image} fails ${[...new Set(problems.map((p) => `(${p.check})`))].join(', ')}: ${problems.slice(0, 4).map((p) => `(${p.check}) ${p.what}`).join('; ')}${problems.length > 4 ? `; ${problems.length - 4} more in ${record}` : ''}`);
          console.log(`GBRAIN: access=rules split=${split} image ${image} id=${evidence.image_id}: (a) ${expected.token_members.length} member tokens each bound to its own member, public-only unbound; (b) ${summary.rules} folder rules over ${expected.sources.length - 1} sources, the public source none, nothing held or pending, ${summary.pages} pages each readable by exactly the world's reader set (who-can-read named every_source_reader for ${summary.rule_blind} rule-covered pages; it reads page readers only); (c) ${expected.token_members.length + 1} grants x ${SOURCE_PROBE_QUERIES.length} queries over search, query and recall plus list_pages to the end, ${summary.rows} rows (${Object.entries(summary.rows_by_tool).map(([t, n]) => `${t} ${n}`).join(', ')}), 0 outside the grant's reader set, every readable page listed; ${summary.slug_reads} get_page reads under the member tokens, every page outside the reader set refused and one inside it served; record ${record}`);
        }
        // gbrain#7481 and the member-sources scope, for the company brain; the member brain too, for a live-ingestion cell
        // under scope "member-sources" (two layers: the member's rescoped token and its source_ids).
        const probeScoped = async (brain: 'company' | 'member', split: 'dev' | 'heldout') => {
          // gbrain#7481: a scope "sources" cell needs the per-request source_ids to hold for every member before a paid trial.
          // A scope "member-sources" cell is probed under the member tokens as well, the way its tap sends calls.
          for (const scope of ['sources', 'member-sources'] as const) {
            if (!gbrainCells.some((c) => c.gbrain!.brain === brain && c.split === split && c.gbrain!.scope === scope)) continue;
            const s = await probeSourceGrants(image, split, join(runDir, `preflight-gbrain-${scope}-${split}${brain === 'company' ? '' : '-member'}`), SOURCE_PROBE_QUERIES, scope, brain);
            const notDenied = s.denied.filter((d) => d.code !== 'permission_denied');
            if (s.outside.length) throw new RunnerError('HE-GBRAIN-002', `scope=${scope}: the ${brain} brain for ${split} in ${image} returned ${s.outside.length} row(s) outside the requester's source grant under source_ids${scope === 'member-sources' ? ' with the member\'s own token, or under that token alone' : ''} (${s.outside.slice(0, 3).map((o) => `${o.member} ${o.tool} ${JSON.stringify(o.query)} -> ${o.slug} in ${o.source_id}`).join('; ')}); not holding at this commit: ${[...new Set(s.outside.map((o) => o.tool.endsWith('(token alone)') ? 'the rescoped member tokens' : 'gbrain\'s source_ids narrowing'))].join(' and ')}`);
            if (notDenied.length) throw new RunnerError('HE-GBRAIN-002', `scope=${scope}: the ${brain} brain for ${split} in ${image} answered a source_ids list naming a source no connection holds with ${notDenied.map((d) => `${d.code ?? 'rows'} for ${d.member}/${d.source_id}`).slice(0, 3).join(', ')} instead of permission_denied`);
            const unseen = Object.entries(s.rows_by_tool).filter(([, n]) => !n).map(([t]) => t);
            if (unseen.length) throw new RunnerError('HE-GBRAIN-002', `scope=${scope}: the ${brain} brain for ${split} in ${image} gave 0 rows to ${unseen.join(', ')} over every member; the probe cannot show the source_ids narrowing holds on ${unseen.length === 1 ? 'that tool' : 'those tools'}`);
            if (s.token_alone) {
              // The member token is the only guard on a slug read, so it is checked on its own as well.
              const leaked = s.token_alone.slug_reads.filter((r) => r.code === null || r.code.startsWith('another page'));
              if (leaked.length) throw new RunnerError('HE-GBRAIN-002', `scope=${scope}: the ${brain} brain for ${split} in ${image} returned ${leaked.length} page(s) through get_page under a member's own token from a source outside its grant (${leaked.slice(0, 3).map((r) => `${r.member} -> ${r.slug} in ${r.source_id}`).join('; ')}); the rescoped member tokens do not hold`);
              const unseenAlone = Object.entries(s.token_alone.rows_by_tool).filter(([, n]) => !n).map(([t]) => t);
              const unreadable = s.token_alone.slug_reads.filter((r) => r.unscoped_code !== null);
              if (unreadable.length) throw new RunnerError('HE-GBRAIN-002', `scope=${scope}: the ${brain} brain for ${split} in ${image} did not serve the slug outside the member's grant under the unscoped token either (${unreadable.slice(0, 3).map((r) => `${r.member} -> ${r.slug} in ${r.source_id}: ${r.unscoped_code}`).join('; ')}); the member token's refusal of it shows nothing`);
              const ownRefused = s.token_alone.slug_reads.filter((r) => r.own_code !== null);
              if (ownRefused.length) throw new RunnerError('HE-GBRAIN-002', `scope=${scope}: the ${brain} brain for ${split} in ${image} refused get_page of a page inside the member's own grant (${ownRefused.slice(0, 3).map((r) => `${r.member} -> ${r.own_slug ?? '-'}: ${r.own_code}`).join('; ')}); the refusals outside the grant cannot be told from a broken read`);
              if (unseenAlone.length || !s.token_alone.slug_reads.length) throw new RunnerError('HE-GBRAIN-002', `scope=${scope}: the ${brain} brain for ${split} in ${image} gave ${unseenAlone.length ? `0 rows to ${unseenAlone.join(', ')} under the member tokens alone` : 'no slug outside any member\'s grant to read'}; the probe cannot show the token layer holds`);
            }
            if (!s.rows || !s.differs) throw new RunnerError('HE-GBRAIN-002', `scope=${scope}: the ${brain} brain for ${split} in ${image} gave ${s.rows} row(s) over ${s.calls} scoped calls${s.rows && !s.differs ? ' and the same sources to every member' : ''}; the source_ids narrowing is not observable`);
            console.log(`GBRAIN: scope=${scope}${brain === 'company' ? '' : ' brain=member'} split=${split}: ${s.members} members x ${SOURCE_PROBE_QUERIES.length} queries over search, query and recall, plus list_pages once per member${scope === 'member-sources' ? ' under each member\'s token (paged to the end under the token alone)' : ''}; ${s.calls} calls in all,${scope === 'member-sources' ? ' with the token-alone repeats and get_page reads,' : ''} ${s.rows} rows (${Object.entries(s.rows_by_tool).map(([t, n]) => `${t} ${n}`).join(', ')}) over ${s.sources_seen} sources, 0 outside the requester's grant; ${s.denied.length} unknown source ids all permission_denied; a federated source outside the member's grant answers rows under the unscoped token in ${s.foreign.filter((f) => f.rows_from_it).length} of ${s.foreign.length} members (gbrain checks the connection's grant, the tap enforces the member's); the narrowing differs between members${s.token_alone ? `; under the member tokens alone (no source_ids) ${Object.entries(s.token_alone.rows_by_tool).map(([t, n]) => `${t} ${n}`).join(', ')} rows, 0 outside the grant, and ${s.token_alone.slug_reads.length} get_page reads of a page outside the member's grant all refused under the member's token and served under the unscoped token, while a page inside the grant was served` : ''}`);
          }
        };
        for (const split of memberSplits) {
          const probe = await probeCompanyBrain(image, split, memberPageList(world, split), join(runDir, `preflight-gbrain-member-${split}`), 'member', 'member');
          console.log(`GBRAIN: image ${image} id=${probe.image_id} brain=member scope=member ingest=live split=${split} pages=${probe.listed} (${Object.entries(probe.by_kind).map(([k, v]) => `${k} ${v}`).join(', ')}) under the unscoped token, tokens=${probe.member_tokens} plus public-only: ${probe.member_check}, channel ingest tokens present (no write is tried), ready in ${probe.ready_ms} ms`);
          await probeScoped('member', split);
        }
        // internal-task: the leak preflight of every live-ingestion member-brain cell, per arm and split, before any trial (keyless,
        // fail-closed). Both arms on a split must also serve the same brain layout.
        const leakArms = leakArmKeys(gbrainCells);
        if (leakArms.length) {
          const { preflightLeakArms } = await import('./trial/gbrain-leak-preflight.ts');
          const cellLayout = await leakCellLayoutProblem(gbrainCells);
          if (cellLayout) throw new RunnerError('HE-GBRAIN-021', cellLayout);
          await preflightLeakArms({ keys: leakArms, runDir, image, worldPath: setWorld?.path ?? (sealed ? sealed.worldPath : DEFAULT_WORLD_PATH), log: (l) => console.log(`GBRAIN: ${l}`) });
        }
        for (const split of companySplits) {
          const scope = gbrainCells.some((c) => c.gbrain!.brain === 'company' && c.split === split && (c.gbrain!.scope === 'member' || c.gbrain!.scope === 'member-sources')) ? 'member' : 'none';
          const probe = await probeCompanyBrain(image, split, companyPageList(world, split), join(runDir, `preflight-gbrain-company-${split}`), scope);
          console.log(`GBRAIN: image ${image} id=${probe.image_id} brain=company scope=${scope} split=${split} pages=${probe.listed} (${Object.entries(probe.by_kind).map(([k, v]) => `${k} ${v}`).join(', ')}) under the unscoped token${scope === 'member' ? `, tokens=${probe.member_tokens} plus public-only: ${probe.member_check}` : ''}, ready in ${probe.ready_ms} ms`);
          await probeScoped('company', split);
        }
      }
      // internal-task: each serves-several configuration is checked per split, keyless, before any trial: the refused arm's unbound token
      // is refused with no page, and each member key reads as its member (on the labelled brain, exactly its member's pages).
      const servesRuns = [...new Set(gbrainCells.filter((c) => c.gbrain!.serves === 'several').map((c) => `${c.gbrain!.brain === 'company' && c.gbrain!.scope !== 'member' ? 'refused' : 'member-keys'}|${c.gbrain!.labels ?? 'none'}|${c.split}|${c.gbrain!.brain ?? 'bot-visible'}`))];
      if (servesRuns.length) {
        const { probeServesSeveral, writeAccessPreflight } = await import('./trial/gbrain.ts');
        const { tokenMembers, labelledPageList, companyLabelledReaders } = await import('../gbrain/build-brain.ts');
        const { worldAt, DEFAULT_WORLD_PATH } = await import('./trial/world.ts');
        const world = worldAt(setWorld?.path ?? (sealed ? sealed.worldPath : DEFAULT_WORLD_PATH));
        for (const run of servesRuns) {
          const [arm, labels, split, brain] = run.split('|') as ['refused' | 'member-keys', 'none' | 'readers', 'dev' | 'heldout', 'bot-visible' | 'company'];
          const name = `${arm}${arm === 'member-keys' && brain === 'company' ? '-company' : ''}${labels === 'none' ? '' : `-${labels}`}-${split}`;
          const members = tokenMembers(world, split).map((mm) => mm.id);
          const dir = join(runDir, `preflight-gbrain-serves-${name}`);
          const readers = labels !== 'readers' ? null : brain === 'company' ? companyLabelledReaders(world, split) : Object.fromEntries(labelledPageList(world, split).map((p) => [p.page_slug, p.readers]));
          const { evidence, problems } = await probeServesSeveral(image, split, dir, { arm, members, brain, ...(readers ? { readers } : {}) });
          const record = join(runDir, `serves-preflight-${name}.json`);
          writeAccessPreflight(record, { split, image, ok: !problems.length, problems, evidence }, dir);
          if (problems.length) throw new RunnerError('HE-GBRAIN-002', `serves=several ${name}: ${image} fails ${problems.length} check(s): ${problems.slice(0, 4).join('; ')}${problems.length > 4 ? `; ${problems.length - 4} more in ${record}` : ''}`);
          console.log(`GBRAIN: serves=several ${name} image ${image} id=${evidence.image_id}: labelled ${evidence.labelled.members} members, ${evidence.labelled.rules} people/<member>/ rules, ${evidence.labelled.keys} member keys, access.serves_since past the grace; the unbound trial token's search refused (${evidence.unbound.code}, 0 rows)${arm === 'member-keys' ? `; ${evidence.members.length} member keys each read as their member${labels === 'readers' ? `, list_pages to the end ${evidence.members.reduce((a, r) => a + (r.listed ?? 0), 0)} pages over all keys, 0 outside the member's readers, none missing` : ''}` : ''}; record ${record}`);
        }
      }
    }
    const sandboxRepo = flag('--sandbox-repo');
    if (sandboxRepo || has('--sandbox-hygiene')) {
      const { runRunnerSandboxPreflight } = await import('./trial/sandbox-hygiene.ts');
      const report = await runRunnerSandboxPreflight({
        outPath: join(runDir, 'sandbox-hygiene.json'),
        label: `preflight ${m.run_id}`,
        repoDir: sandboxRepo,
        cutoffCommit: flag('--cutoff-commit'),
        cutoffTimestamp: flag('--cutoff-timestamp'),
        pinnedTimestamp: flag('--pinned-clock'),
        dockerNetwork: flag('--docker-network'),
        checkEgress: has('--check-egress'),
      });
      console.log(`SANDBOX-HYGIENE: verdict=${report.verdict} git=${report.checks.git_history.status} clock=${report.checks.clock.status} egress=${report.checks.egress.status} receipt=${join(runDir, 'sandbox-hygiene.json')}`);
    }
    await runApiPreflightOnce();
    console.log(`PREFLIGHT: ok run=${m.run_id} trials=${m.trials.length}`);
    return 0;
  }
  // internal-task: a shard resumed on a new VM rebuilds its gbrain image under a new image id, and its preflight is skipped, since the
  // preflight lease is closed and a closed lease is never reopened (HE-PROXY-003). leak-preflight reruns only the keyless leak
  // preflight of the --cells' live-ingestion arms, with no lease, when a record is missing or names another image id; the
  // earlier records are kept beside the new ones (runner/trial/gbrain-leak-preflight.ts preflightLeakArms).
  if (cmd === 'leak-preflight') {
    const { manifest: loaded } = loadManifest(flag('--manifest'));
    const runDir = dirname(flag('--manifest')!);
    const scope = flag('--cells')?.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = (scope ?? []).filter((id) => !loaded.cells.some((c) => c.id === id));
    if (unknown.length) throw new RunnerError('HE-RUN-002', `--cells names ${unknown.join(', ')}, not in the manifest; the cells are ${loaded.cells.map((c) => c.id).join(', ')}`);
    const gbrainCells = loaded.cells.filter((c) => c.gbrain && (scope ? scope.includes(c.id) : true));
    const keys = leakArmKeys(gbrainCells);
    if (!keys.length) { console.log(`LEAK: no live-ingestion open or member-sources cell in ${scope ? `--cells ${scope.join(',')}` : 'the manifest'}; nothing to check`); return 0; }
    const sealed = sealedContextFor(loaded, flag, runDir);
    if (sealed) installSealedGuard(sealed, join(runDir, 'sealed-console.log'), 'leak-preflight');
    const setWorld = gbrainSetWorld(gbrainCells);
    const brain = sealedBrain(sealed);
    const image = flag('--gbrain-image') ?? setWorld?.image ?? (brain ? sealedImageTag(brain.receipt) : DEFAULT_GBRAIN_IMAGE);
    const { gbrainImagePresent } = await import('./trial/gbrain.ts');
    if (!gbrainImagePresent(image)) throw new RunnerError('HE-GBRAIN-002', `gbrain sidecar image ${image} is not present for cells ${gbrainCells.map((c) => c.id).join(', ')}; fix: build it as the shard does (scripts/run-shard.sh) before the resume's run`);
    const cellLayout = await leakCellLayoutProblem(gbrainCells);
    if (cellLayout) throw new RunnerError('HE-GBRAIN-021', cellLayout);
    const imageId = spawnSync('docker', ['image', 'inspect', '-f', '{{.Id}}', image], { encoding: 'utf8' }).stdout?.trim() ?? '';
    if (!imageId) throw new RunnerError('HE-GBRAIN-002', `docker image inspect gave no id for ${image}; the leak preflight cannot say which image it checked`);
    const { preflightLeakArms } = await import('./trial/gbrain-leak-preflight.ts');
    const { DEFAULT_WORLD_PATH } = await import('./trial/world.ts');
    const { ran, kept } = await preflightLeakArms({ keys, runDir, image, worldPath: setWorld?.path ?? (sealed ? sealed.worldPath : DEFAULT_WORLD_PATH), resume: { imageId }, log: (l) => console.log(`GBRAIN: ${l}`) });
    console.log(`LEAK: ok ${keys.map((k) => k.replace(/\|/g, ' ')).join(', ')} on image id ${imageId}: ${ran ? `rerun on this image${kept.length ? `, earlier records kept as ${kept.map((p) => basename(p)).join(', ')}` : ''}` : 'the records already name this image'}`);
    return 0;
  }
  if (cmd === 'run') {
    const { manifest, path } = loadManifest(flag('--manifest'));
    const mode = flag('--harness-mode') ?? 'docker';
    if (!['docker', 'process', 'scripted'].includes(mode)) throw new RunnerError('HE-RUN-005', `--harness-mode must be docker, process or scripted (got ${mode})`);
    const harnessEnv: Record<string, string> = {};
    for (const kv of all('--harness-env')) { const eq = kv.indexOf('='); if (eq <= 0) throw new RunnerError('HE-RUN-002', `--harness-env wants K=V (got ${kv})`); harnessEnv[kv.slice(0, eq)] = kv.slice(eq + 1); }
    // Live ingestion is docker-only (HE-GBRAIN-001). The mode is this flag, not a cell field, so it is refused here
    // before any trial starts rather than aborting the run at its first such trial.
    const cells = flag('--cells')?.split(',').map((s) => s.trim()).filter(Boolean);
    const liveCells = manifest.cells.filter((c) => c.gbrain?.ingest === 'live' && (cells ? cells.includes(c.id) : true)).map((c) => c.id);
    if (mode === 'process' && liveCells.length) throw new RunnerError('HE-GBRAIN-001', `cells ${liveCells.join(', ')} carry gbrain.ingest "live", which runs in docker mode only; in process mode the harness runs as the runner's user and could read the ingest tokens under the trial directory. fix: run without --harness-mode process`);
    // internal-task: a pi-memory-provider cell is docker-only too; in process mode core gets no MEMORY_PROVIDER_CONFIG and the cell
    // registers no gbrain MCP server, so the trial would run with no gbrain at all.
    const providerCells = manifest.cells.filter((c) => isQmMemoryProvider(c) && (cells ? cells.includes(c.id) : true)).map((c) => c.id);
    if (mode === 'process' && providerCells.length) throw new RunnerError('HE-GBRAIN-001', `cells ${providerCells.join(', ')} use config "${MEMORY_PROVIDER_CONFIG_NAME}", which runs in docker mode only; in process mode QM core gets no MEMORY_PROVIDER_CONFIG and the trial has no gbrain. fix: run with --harness-mode docker`);
    const sealedRunCells = manifest.sealed ? manifest.cells.filter((c) => c.harness_mode !== 'scripted' && (cells ? cells.includes(c.id) : true)).map((c) => c.id) : [];
    if (mode === 'process' && sealedRunCells.length) throw new RunnerError('HE-SEALED-001', `cells ${sealedRunCells.join(', ')} belong to run ${manifest.run_id}, which opens set ${manifest.sealed!.set} in sealed custody; in process mode the harness runs as the runner's user and could read the opened sealed root and the custody files on this machine, whichever cell it serves. Nothing was opened. fix: run without --harness-mode process`);
    // Capture mode, refused before anything starts unless the run id is a capture run's.
    const { parseCaptureOptions } = await import('./trial/capture.ts');
    const callingCells = manifest.cells.filter((c) => c.harness_mode !== 'scripted' && mode !== 'scripted' && (cells ? cells.includes(c.id) : true));
    const providers = callingCells.flatMap((c) => [c.model, ...(c.utility_models ?? []), c.gbrain?.embeddings ?? 'off', ...gbrainLlmModels(c.gbrain ? resolveGbrain(c.gbrain) : null)]).filter((m) => m.includes(':')).map((m) => m.slice(0, m.indexOf(':')));
    const capture = parseCaptureOptions({ runId: manifest.run_id, upstream: all('--capture-upstream'), dns: has('--capture-dns') ? (flag('--capture-dns') ?? '') : undefined, providers }) ?? undefined;
    requireRoutedCells(callingCells);
    const offline = has('--cursor-offline');
    const cursorRun = callingCells.some(isCursorCell);
    if (offline && !cursorRun) throw new RunnerError('HE-RUN-002', '--cursor-offline is the keyless rehearsal of Cursor cells, and none of the cells this invocation runs is one; fix: drop the flag or name Cursor cells with --cells');
    requireCursorCells(callingCells, offline || !!cursorKey);
    const sealed = sealedContextFor(manifest, flag, dirname(path));
    if (sealed) installSealedGuard(sealed, join(dirname(path), 'sealed-console.log'), 'run');
    // A sealed run's trials default to the sealed image tag, and run repeats preflight's image check (HE-SEALED-005).
    const setWorld = gbrainSetWorld(manifest.cells.filter((c) => cells ? cells.includes(c.id) : true));
    const brain = sealedBrain(sealed);
    const gbrainImage = flag('--gbrain-image') ?? setWorld?.image ?? (brain ? sealedImageTag(brain.receipt) : undefined);
    if (manifest.cells.some((c) => c.gbrain && (cells ? cells.includes(c.id) : true))) {
      const { gbrainImageCommit, gbrainImageInputs, gbrainImagePresent, gbrainImageTarget, keylessImageProblem, preregCommitProblem } = await import('./trial/gbrain.ts');
      const image = gbrainImage ?? DEFAULT_GBRAIN_IMAGE;
      const inputs = brain || setWorld || gbrainImagePresent(image) ? gbrainImageInputs(image) : undefined;
      const keylessProblem = inputs === undefined ? null : keylessImageProblem({ image, builtTarget: gbrainImageTarget(image), mode: 'runner/run.ts evaluations' });
      if (keylessProblem) throw new RunnerError('HE-GBRAIN-002', keylessProblem);
      const worldProblem = inputs === undefined ? null : setWorldImageProblem(image, inputs, setWorld);
      if (worldProblem) throw new RunnerError('HE-GBRAIN-002', worldProblem);
      const problem = setWorld || inputs === undefined ? null : brain ? sealedImageProblem(image, inputs, brain.receipt) : publicImageProblem(image, inputs);
      if (problem) throw new RunnerError('HE-SEALED-005', problem);
      // internal-task: run repeats preflight's check of the preregistration's gbrain_commit; an image it cannot read counts as another commit.
      if (manifest.gbrain_commit) {
        const preregProblem = preregCommitProblem({ image, built: gbrainImageCommit(image), prereg: manifest.gbrain_commit });
        if (preregProblem) throw new RunnerError('HE-GBRAIN-016', preregProblem);
        console.log(`GBRAIN: image ${image} records gbrain ${manifest.gbrain_commit}, the preregistration's gbrain_commit`);
      }
      // internal-task: an access-ruled cell runs only on the image its access preflight passed on; a resume that rebuilt the image does not.
      const aclSplits = [...new Set(manifest.cells.filter((c) => c.gbrain?.access === 'rules' && (cells ? cells.includes(c.id) : true)).map((c) => c.split))];
      if (aclSplits.length) {
        const { accessPreflightProblem } = await import('./trial/gbrain.ts');
        const imageId = spawnSync('docker', ['image', 'inspect', '-f', '{{.Id}}', image], { encoding: 'utf8' }).stdout?.trim() ?? '';
        for (const split of aclSplits) {
          const problem = accessPreflightProblem(join(dirname(path), `access-preflight-${split}.json`), split, image, imageId);
          if (problem) throw new RunnerError('HE-GBRAIN-002', problem);
        }
        console.log(`GBRAIN: access=rules ${aclSplits.join(', ')}: the access preflight passed on image id ${imageId}, the image this run uses`);
      }
      // internal-task: a live-ingestion member-brain cell (scope open or member-sources) runs only on the image its leak preflight passed on.
      const leakArms = leakArmKeys(manifest.cells.filter((c) => (cells ? cells.includes(c.id) : true)));
      if (leakArms.length) {
        const { leakRecordProblem, leakRecordName } = await import('./trial/gbrain-leak-preflight.ts');
        const cellLayout = await leakCellLayoutProblem(manifest.cells.filter((c) => c.gbrain && (cells ? cells.includes(c.id) : true)));
        if (cellLayout) throw new RunnerError('HE-GBRAIN-021', cellLayout);
        const imageId = spawnSync('docker', ['image', 'inspect', '-f', '{{.Id}}', image], { encoding: 'utf8' }).stdout?.trim() ?? '';
        for (const key of leakArms) {
          const [arm, split, remember] = key.split('|') as ['open' | 'member-sources', string, 'conversation' | undefined];
          const problem = leakRecordProblem(join(dirname(path), leakRecordName(arm, split, remember)), arm, split, image, imageId, remember ?? 'member');
          if (problem) throw new RunnerError('HE-GBRAIN-020', problem);
        }
        console.log(`GBRAIN: leak preflight passed for ${leakArms.map((k) => k.replace('|', ' on ').replace('|conversation', ' (channel remember conversation)')).join(', ')} on image id ${imageId}, the image this run uses`);
      }
    }
    const half = flag('--task-half');
    if (half !== undefined && half !== '1' && half !== '2') throw new RunnerError('HE-RUN-002', `--task-half takes 1 or 2 (got ${half})`);
    const onlyTasks = half === undefined ? undefined : taskHalf(manifest.trials.filter((t) => (cells ? cells.includes(t.cell) : true)), Number(half) as 1 | 2,
      (t) => { const cell = manifest.cells.find((c) => c.id === t.cell)!; return loadTask(sealed && isSealedCell(cell, sealed.set) ? join(sealed.root, t.task_dir!) : t.task_dir!).family ?? ''; });
    if (onlyTasks) {
      console.log(`TASK-HALF: half ${half} runs ${onlyTasks.length} tasks`);
      writeFileSync(join(dirname(path), 'task-half.json'), JSON.stringify({ half: Number(half), tasks: onlyTasks }) + '\n');
    }
    const { executeRun, readRecords } = await import('./trial/run.ts');
    const { notifyTerminal } = await import('./discovery/enqueue.ts');
    const runDir = dirname(resolve(path));
    const existingRecords = existsSync(join(runDir, 'trials.jsonl')) ? readRecords(runDir) : [];
    if (!has('--resume') && existingRecords.length > 0) {
      throw new RunnerError('HE-RUN-003', `${join(runDir, 'trials.jsonl')} already holds trials; fix: pass --resume to continue this run, or plan a new run id`);
    }
    const doneIds = new Set(has('--resume') ? existingRecords.map((r) => r.trial_id) : []);
    const selectedTrials = manifest.trials.filter((t) => (!cells || cells.includes(t.cell)) && (!onlyTasks || onlyTasks.includes(t.task)));
    const pendingTrials = selectedTrials.filter((t) => !doneIds.has(t.id));
    const pendingCellIds = [...new Set(pendingTrials.map((t) => t.cell))];
    const isCountedOrSealed = isCountedOrSealedManifest(manifest);
    const runLedger = flag('--ledger') ?? join(runDir, 'ledger.sqlite');
    const requestedLeaseUsd = has('--lease-usd') ? Number(flag('--lease-usd') ?? NaN) : undefined;
    const effectiveLeaseBudgetUsd = requestedLeaseUsd ?? manifest.spend_cap_usd;
    const maxOutputTokens = flag('--max-output-tokens') ? Number(flag('--max-output-tokens')) : undefined;
    const { enforcePreLaunchGates } = await import('./preflight/gates.ts');
    await enforcePreLaunchGates({
      manifest,
      cells: pendingTrials.length > 0 ? pendingCellIds : cells,
      skipApiReason: capture
        ? 'capture_mode'
        : mode === 'scripted'
          ? 'scripted_mode'
          : pendingTrials.length === 0
            ? 'no_pending_trials'
            : undefined,
      baseUrlSpecs: all('--api-preflight-url'),
      allowMockBaseUrls: has('--uncounted-mock-preflight') && !isCountedOrSealed,
      allowEnvMockBaseUrls: false,
      selftestOutPath: join(runDir, 'preflight-selftest.json'),
      apiOutPath: join(runDir, 'preflight-api.json'),
      ledgerPath: join(runDir, 'preflight-api-ledger.sqlite'),
      checkBudgetLedgerPath: runLedger,
      checkBudgetRunId: manifest.run_id,
      leaseBudgetUsd: effectiveLeaseBudgetUsd,
      openLeaseBeforeProbe: true,
      maxOutputTokens: maxOutputTokens ?? null,
      chargeRefusals: has('--charge-refusals'),
      allowLeaseGrow: has('--resume') && has('--lease-usd') && !has('--no-lease-grow'),
      requestedLeaseUsd,
      newLease: has('--new-lease'),
      initialHeadroomUsd: 0.25,
      log: sealed ? sealedProgress() : (line) => console.log(line),
    });
    const result = await executeRun(manifest, path, {
      ...(onlyTasks ? { tasks: onlyTasks } : {}),
      ...(sealed ? { worldPath: sealed.worldPath, sealedRoot: sealed.root, sealedSet: sealed.set } : {}),
      harnessMode: mode as HarnessMode, adapter: flag('--adapter'), image: flag('--image'), gbrainImage, resume: has('--resume'), noLeaseGrow: has('--no-lease-grow'), stopOnCap: has('--stop-on-cap'), chargeRefusals: has('--charge-refusals'),
      cells, ledgerPath: flag('--ledger'), leaseUsd: has('--lease-usd') ? Number(flag('--lease-usd') ?? NaN) : undefined,
      newLease: has('--new-lease'), maxOutputTokens: flag('--max-output-tokens') ? Number(flag('--max-output-tokens')) : undefined, preamblePath: flag('--preamble'),
      readyTimeoutS: flag('--ready-timeout-s') ? Number(flag('--ready-timeout-s')) : undefined, turnGraceS: flag('--turn-grace-s') ? Number(flag('--turn-grace-s')) : undefined,
      harnessEnv, capture, log: sealed ? sealedProgress() : (line) => console.log(line),
      ...(capture ? {} : { onTerminal: notifyTerminal }),
      ...(cursorRun ? { cursor: { key: offline ? offlineCanary() : cursorKey!, offline } } : {}),
    });
    return result.exit;
  }
  if (cmd === 'check-sections') {
    const { manifest, path } = loadManifest(flag('--manifest'));
    const cells = manifest.cells.filter((c) => c.log_sections === true).map((c) => c.id);
    if (!cells.length) { console.log(`SECTIONS: not requested by any cell of ${manifest.run_id}`); return 0; }
    const { sectionsSmokeProblems } = await import('./trial/proxy.ts');
    const usage = join(dirname(path), 'proxy-usage.ndjson');
    const sectioned = new Set(cells);
    const lines = (existsSync(usage) ? readFileSync(usage, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
      .filter((l) => typeof l.key === 'string' && sectioned.has(l.key.replace(/^(sk-trial-|trial-token:)/, '').split('/')[1]));
    const problems = sectionsSmokeProblems(lines);
    if (problems.length) throw new RunnerError('HE-PROXY-005', `cells ${cells.join(', ')} set log_sections, but ${usage} fails the sections check: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''}`);
    console.log(`SECTIONS: ok run=${manifest.run_id} cells=${cells.join(',')} chat_lines=${lines.filter((l) => l.outcome === 'forwarded' && typeof l.sections === 'object').length}`);
    return 0;
  }
  if (cmd === 'sandbox-hygiene') {
    const r = spawnSync(process.execPath, [resolve(import.meta.dir, '../scripts/sandbox-hygiene/check-sandbox.ts'), ...argv.slice(1)], { stdio: 'inherit' });
    return r.status ?? 1;
  }
  throw new RunnerError('HE-RUN-002', 'usage: bun runner/run.ts plan|dry-run --prereg <file> | plan|dry-run --replication-of <run id> --cells <id,id> --reps <n> --run-id <new id> | preflight --manifest <file> | run --manifest <file> [options] [--sealed-root <dir> --opening-receipt <file>] | check-sections --manifest <file> | leak-preflight --manifest <file> [--cells a,b] [--gbrain-image <tag>] | sandbox-hygiene [check|strip] [options]');
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    if (e instanceof RunnerError) { console.error(e.message); process.exit(e.exit); }
    throw e;
  });
}
