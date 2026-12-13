#!/usr/bin/env bun
/**
 * Isolated gbrain#11746@7da23de9c1c3 adapter for Execution Memory & Learning Transfer.
 *
 * Enforces every GBRA-108 & preregistration invariant fail-closed:
 *   1. Verifies pinned garrytan/gbrain HEAD (7da23de9c1c32cedbf4ab703bb055b8975416d87)
 *      and tree SHA (31a1aedb90b93ede91770cd41220aa81c30d4703).
 *   2. Exports strictly schema-valid engineering-event/v1 fixtures (0 redactions,
 *      main|check streams, <=512 dictionary, physical truncation at first_available_at <= cutoff).
 *   3. Runs gbrain in an isolated temp HOME/GBRAIN_HOME with scrubbed env (--no-env-file),
 *      PGLite --no-embedding, --dry-run + --apply (+ --resume <receipt> on exit 11),
 *      asserting 0 redacted rows and 100% committed/searchable parity.
 *   4. Clones the immutable per-cutoff PGLite snapshot into a fresh per-trial temp home,
 *      executes real `gbrain episodes query --json` calls, and verifies zero probe write-back.
 */

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ExecutionEvent, QueryAuthContext } from './contract.ts';
import {
  buildPhysicallyTruncatedFixture,
  GBRAIN_CANDIDATE_PIN,
  validateStrictEngineeringFixture,
} from './interchange.ts';
import type { MemoryQueryLogEntry } from './live-runner.ts';

export interface GbrainPinCheck {
  ok: boolean;
  head_commit: string;
  tree_sha: string;
  expected_commit: string;
  expected_tree: string;
  error?: string;
}

export function verifyPinnedGbrainCheckout(gbrainDir: string): GbrainPinCheck {
  const absDir = resolve(gbrainDir);
  if (!existsSync(join(absDir, 'src/cli.ts'))) {
    return {
      ok: false,
      head_commit: '',
      tree_sha: '',
      expected_commit: GBRAIN_CANDIDATE_PIN.commit,
      expected_tree: GBRAIN_CANDIDATE_PIN.tree,
      error: `gbrain checkout missing src/cli.ts at ${absDir}`,
    };
  }
  const headProc = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: absDir });
  const treeProc = Bun.spawnSync(['git', 'rev-parse', 'HEAD^{tree}'], { cwd: absDir });
  const trackedDirtyProc = Bun.spawnSync(['git', 'status', '--porcelain', '--untracked-files=no'], { cwd: absDir });
  const srcStatusProc = Bun.spawnSync(['git', 'status', '--porcelain', '--', 'src/'], { cwd: absDir });
  const head = headProc.stdout.toString('utf8').trim();
  const tree = treeProc.stdout.toString('utf8').trim();
  const trackedDirty = trackedDirtyProc.stdout.toString('utf8').trim();
  const srcDirty = srcStatusProc.stdout.toString('utf8').trim();
  const cleanWorkingTree =
    trackedDirtyProc.exitCode === 0 &&
    srcStatusProc.exitCode === 0 &&
    trackedDirty.length === 0 &&
    srcDirty.length === 0;
  const pinMatch =
    headProc.exitCode === 0 &&
    treeProc.exitCode === 0 &&
    head === GBRAIN_CANDIDATE_PIN.commit &&
    tree === GBRAIN_CANDIDATE_PIN.tree;
  const ok = pinMatch && cleanWorkingTree;
  return {
    ok,
    head_commit: head,
    tree_sha: tree,
    expected_commit: GBRAIN_CANDIDATE_PIN.commit,
    expected_tree: GBRAIN_CANDIDATE_PIN.tree,
    error: ok
      ? undefined
      : !pinMatch
        ? `gbrain pin mismatch at ${absDir}: got HEAD=${head} tree=${tree}, expected HEAD=${GBRAIN_CANDIDATE_PIN.commit} tree=${GBRAIN_CANDIDATE_PIN.tree}`
        : `gbrain working tree dirty at ${absDir}: ${(trackedDirty || srcDirty).slice(0, 200)}`,
  };
}

function runIsolatedGbrainCli(
  gbrainDir: string,
  homeDir: string,
  args: readonly string[],
  timeoutMs = 120_000,
): { exitCode: number; stdout: string; stderr: string; latencyMs: number } {
  const t0 = performance.now();
  const proc = Bun.spawnSync(['bun', '--no-env-file', 'src/cli.ts', ...args], {
    cwd: gbrainDir,
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: homeDir,
      GBRAIN_HOME: homeDir,
      TMPDIR: homeDir,
      NO_COLOR: '1',
    },
    timeout: timeoutMs,
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString('utf8'),
    stderr: proc.stderr.toString('utf8'),
    latencyMs: Math.round(performance.now() - t0),
  };
}

function hashDirectoryContents(dir: string): { sha256: string; containsNeedle: (needle: string) => boolean } {
  const h = createHash('sha256');
  const files: string[] = [];
  const walk = (cur: string, relBase: string): void => {
    const entries = readdirSync(cur).sort();
    for (const name of entries) {
      const full = join(cur, name);
      const rel = relBase ? `${relBase}/${name}` : name;
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        files.push(full);
        h.update(rel + '\0');
        h.update(readFileSync(full));
      }
    }
  };
  if (existsSync(dir)) walk(dir, '');
  const sha256 = h.digest('hex');
  return {
    sha256,
    containsNeedle: (needle: string) => {
      if (!needle) return false;
      const needleBuf = Buffer.from(needle, 'utf8');
      for (const f of files) {
        if (readFileSync(f).includes(needleBuf)) return true;
      }
      return false;
    },
  };
}

export interface GbrainCutoffSnapshot {
  gbrainDir: string;
  rootDir: string;
  fixtureDir: string;
  snapshotHomeDir: string;
  sourceId: string;
  project: string;
  availableThrough: string;
  dictionary: string[];
  handleMap: Record<string, string>;
  rawIdByHandle: Record<string, string>;
  exportedEventCount: number;
  committedCount: number;
  searchableCount: number;
  redactedCount: number;
  applyBatches: number;
  importLatencyMs: number;
  snapshotDigest: string;
  cleanup: () => void;
}

export function buildIsolatedGbrainCutoffSnapshot(opts: {
  gbrainDir: string;
  allEvents: readonly ExecutionEvent[];
  checkpointCutoffIso: string;
  auth: QueryAuthContext;
  parentTempDir?: string;
}): GbrainCutoffSnapshot {
  const pin = verifyPinnedGbrainCheckout(opts.gbrainDir);
  if (!pin.ok) {
    throw new Error(`GBRAIN_PIN_MISMATCH: ${pin.error}`);
  }

  const t0 = performance.now();
  const rootDir = mkdtempSync(join(opts.parentTempDir ?? tmpdir(), 'em-gbrain-snap-'));
  const fixtureDir = join(rootDir, 'fixture');
  const snapshotHomeDir = join(rootDir, 'home');

  try {
    const truncated = buildPhysicallyTruncatedFixture(
      opts.allEvents,
      opts.checkpointCutoffIso,
      opts.auth,
      fixtureDir,
    );
    const strict = validateStrictEngineeringFixture(truncated);
    if (!strict.ok) {
      throw new Error(
        `STRICT_ENGINEERING_EVENT_PARITY_FAILED: ${strict.errors.slice(0, 5).join('; ')}`,
      );
    }

    const manifestPath = join(fixtureDir, 'fixture.json');
    const sourceId = truncated.manifest.source_id;
    const project = truncated.manifest.project;
    const scope = ['--source', sourceId, '--project', project, '--json'];

    const initR = runIsolatedGbrainCli(opts.gbrainDir, snapshotHomeDir, ['init', '--pglite', '--no-embedding']);
    if (initR.exitCode !== 0) {
      throw new Error(`gbrain init failed (${initR.exitCode}): ${initR.stderr.slice(0, 400)}`);
    }

    const srcR = runIsolatedGbrainCli(opts.gbrainDir, snapshotHomeDir, ['sources', 'add', sourceId]);
    if (srcR.exitCode !== 0) {
      throw new Error(`gbrain sources add failed (${srcR.exitCode}): ${srcR.stderr.slice(0, 400)}`);
    }

    const dryR = runIsolatedGbrainCli(opts.gbrainDir, snapshotHomeDir, [
      'episodes', 'import', ...scope,
      '--manifest', manifestPath,
      '--available-through', opts.checkpointCutoffIso,
      '--dry-run',
    ]);
    if (dryR.exitCode !== 0) {
      throw new Error(`gbrain episodes import --dry-run failed (${dryR.exitCode}): ${dryR.stderr.slice(0, 400)} ${dryR.stdout.slice(0, 400)}`);
    }
    const dryJson = JSON.parse(dryR.stdout) as { redacted?: number };
    if ((dryJson.redacted ?? 0) !== 0) {
      throw new Error(`GBRAIN_REDACTION_NONZERO_DRY_RUN: redacted=${dryJson.redacted}`);
    }

    let applyR = runIsolatedGbrainCli(opts.gbrainDir, snapshotHomeDir, [
      'episodes', 'import', ...scope,
      '--manifest', manifestPath,
      '--available-through', opts.checkpointCutoffIso,
      '--apply',
    ]);
    let applyBatches = 0;
    let totalRedacted = 0;
    let lastJson: {
      committed?: number;
      searchable?: number;
      redacted?: number;
      more?: boolean;
      receipt?: string;
    } = {};

    while (true) {
      applyBatches++;
      if (applyR.exitCode !== 0 && applyR.exitCode !== 11) {
        throw new Error(
          `gbrain episodes import --apply failed (${applyR.exitCode}): ${applyR.stderr.slice(0, 400)} ${applyR.stdout.slice(0, 400)}`,
        );
      }
      lastJson = JSON.parse(applyR.stdout) as typeof lastJson;
      totalRedacted += Number(lastJson.redacted ?? 0);
      if (applyR.exitCode === 0 && !lastJson.more) break;
      if (!lastJson.receipt) {
        throw new Error(`gbrain episodes import exit 11 missing receipt: ${applyR.stdout.slice(0, 300)}`);
      }
      if (applyBatches > 50) {
        throw new Error('gbrain episodes import exceeded 50 resume batches');
      }
      applyR = runIsolatedGbrainCli(opts.gbrainDir, snapshotHomeDir, [
        'episodes', 'import', ...scope,
        '--manifest', manifestPath,
        '--available-through', opts.checkpointCutoffIso,
        '--apply',
        '--resume',
        String(lastJson.receipt),
      ]);
    }

    if (totalRedacted !== 0) {
      throw new Error(`GBRAIN_REDACTION_NONZERO_APPLY: redacted=${totalRedacted}`);
    }
    if ((lastJson.committed ?? 0) !== truncated.events.length || (lastJson.searchable ?? 0) !== truncated.events.length) {
      throw new Error(
        `GBRAIN_IMPORT_COUNT_MISMATCH: exported=${truncated.events.length} committed=${lastJson.committed} searchable=${lastJson.searchable}`,
      );
    }

    const rawIdByHandle: Record<string, string> = {};
    for (const [rawId, handle] of Object.entries(truncated.handle_map)) {
      rawIdByHandle[handle] = rawId;
    }

    const { sha256 } = hashDirectoryContents(snapshotHomeDir);

    return {
      gbrainDir: resolve(opts.gbrainDir),
      rootDir,
      fixtureDir,
      snapshotHomeDir,
      sourceId,
      project,
      availableThrough: opts.checkpointCutoffIso,
      dictionary: [...truncated.manifest.dictionary],
      handleMap: truncated.handle_map,
      rawIdByHandle,
      exportedEventCount: truncated.events.length,
      committedCount: lastJson.committed ?? 0,
      searchableCount: lastJson.searchable ?? 0,
      redactedCount: totalRedacted,
      applyBatches,
      importLatencyMs: Math.round(performance.now() - t0),
      snapshotDigest: sha256,
      cleanup: () => {
        rmSync(rootDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    rmSync(rootDir, { recursive: true, force: true });
    throw err;
  }
}

export type GbrainEpisodeView = 'timeline' | 'tree' | 'search' | 'event' | 'recurrence';

export interface GbrainEpisodeQueryParams {
  view: GbrainEpisodeView;
  event?: string;
  run?: string;
  tool?: string;
  skill?: string;
  revision?: string;
  outcome?: string;
  experiment?: string;
  term?: string;
  since?: string;
  until?: string;
  cursor?: string;
  limit?: number;
}

const VALID_VIEWS = new Set<GbrainEpisodeView>(['timeline', 'tree', 'search', 'event', 'recurrence']);

const AGENT_CAUSED_GBRAIN_ERROR_CODES = new Set([
  'episodes_invalid',
  'cursor_stale',
  'episodes_not_found',
  'episodes_confirmation',
]);

/**
 * Classifies a non-zero `gbrain episodes query --json` exit into either:
 *   - agent-caused argument validation error (e.g. bad --since format, stale cursor -> NOT infra_error,
 *     returned to the model as a tool error and kept inside the pass-rate denominator like other setups), or
 *   - real infrastructure failure (spawn/timeout/signal, DB lock/unavailable, non-JSON crash -> infra_error).
 */
export function isAgentCausedGbrainCliError(stdout: string, stderr: string): boolean {
  for (const raw of [stdout, stderr]) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { code?: unknown; error?: { code?: unknown; fix?: { actor?: unknown } }; fix?: { actor?: unknown } };
      const code = typeof parsed.code === 'string'
        ? parsed.code
        : typeof parsed.error?.code === 'string'
          ? parsed.error.code
          : null;
      const actor = parsed.fix?.actor ?? parsed.error?.fix?.actor;
      if (code && AGENT_CAUSED_GBRAIN_ERROR_CODES.has(code)) return true;
      if (actor === 'agent' && code && code !== 'episodes_failed') return true;
    } catch {
      // ignore non-JSON stream
    }
  }
  return false;
}

/** Strips null/undefined/empty-array boilerplate keys without altering or inventing any field value. */
function compactGbrainItem(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (k === 'schema_version' || k === 'source_id' || k === 'tenant' || k === 'project' || k === 'room') continue;
    if (k === 'origin' || k === 'input_id' || k === 'producer' || k === 'principal') continue;
    out[k] = v;
  }
  return out;
}

export class GbrainCandidateMemoryClient {
  private readonly snapshot: GbrainCutoffSnapshot;
  readonly trialHomeDir: string;
  readonly trialDbPath: string;
  private readonly initialHomeHash: string;
  private readonly cliInfraErrors: string[] = [];
  private cleanedUp = false;
  readonly queryLog: MemoryQueryLogEntry[] = [];

  constructor(snapshot: GbrainCutoffSnapshot) {
    this.snapshot = snapshot;
    this.trialHomeDir = mkdtempSync(join(tmpdir(), 'em-gbrain-trial-'));
    try {
      cpSync(snapshot.snapshotHomeDir, this.trialHomeDir, { recursive: true });
      // Re-root .gbrain/config.json database_path from the shared snapshot home to THIS trial copy
      // so every query and status check executes strictly against the isolated per-trial PGLite copy.
      const cfgPath = join(this.trialHomeDir, '.gbrain', 'config.json');
      if (!existsSync(cfgPath)) {
        throw new Error(`GBRAIN_TRIAL_CONFIG_MISSING: ${cfgPath}`);
      }
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      const targetDbPath = join(this.trialHomeDir, '.gbrain', 'brain.pglite');
      if (!existsSync(targetDbPath)) {
        throw new Error(`GBRAIN_TRIAL_DB_MISSING: ${targetDbPath}`);
      }
      cfg.database_path = targetDbPath;
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      this.trialDbPath = targetDbPath;
      this.initialHomeHash = hashDirectoryContents(this.trialHomeDir).sha256;
    } catch (err) {
      rmSync(this.trialHomeDir, { recursive: true, force: true });
      throw err;
    }
  }

  getInfraError(): string | null {
    return this.cliInfraErrors.length > 0 ? this.cliInfraErrors.join(' | ').slice(0, 300) : null;
  }

  /**
   * Executes a real read-only `gbrain episodes query --json` call against this trial's
   * isolated PGLite snapshot (never invoking any non-gbrain search fallback).
   */
  queryEpisodes(params: GbrainEpisodeQueryParams): string {
    const view: GbrainEpisodeView = VALID_VIEWS.has(params.view) ? params.view : 'timeline';
    const rawLimit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? Math.trunc(params.limit) : 25;
    const limit = Math.max(1, Math.min(rawLimit, 50));

    const args = [
      'episodes',
      'query',
      '--source',
      this.snapshot.sourceId,
      '--project',
      this.snapshot.project,
      '--view',
      view,
      '--limit',
      String(limit),
      '--json',
    ];
    const optStr = (flag: string, val?: string) => {
      if (typeof val === 'string' && val.trim().length > 0) {
        args.push(flag, val.trim());
      }
    };
    optStr('--event', params.event);
    optStr('--run', params.run);
    optStr('--tool', params.tool);
    optStr('--skill', params.skill);
    optStr('--revision', params.revision);
    optStr('--outcome', params.outcome);
    optStr('--experiment', params.experiment);
    optStr('--term', params.term);
    optStr('--since', params.since);
    optStr('--until', params.until);
    optStr('--cursor', params.cursor);

    const res = runIsolatedGbrainCli(this.snapshot.gbrainDir, this.trialHomeDir, args, 60_000);
    if (res.exitCode !== 0) {
      if (!isAgentCausedGbrainCliError(res.stdout, res.stderr)) {
        this.cliInfraErrors.push(`gbrain_query_exit_${res.exitCode}: ${(res.stderr || res.stdout).trim().slice(0, 140)}`);
      }
      const errOut = JSON.stringify({
        ok: false,
        exit_code: res.exitCode,
        error: (res.stderr || res.stdout).slice(0, 500),
      });
      this.queryLog.push({
        tool: 'gbrain_episode_query',
        query: JSON.stringify({ ...params, view, limit }),
        returned_event_ids: [],
        returned_sha256: createHash('sha256').update(errOut).digest('hex'),
        latency_ms: res.latencyMs,
      });
      return errOut;
    }

    let parsed: {
      items?: Array<Record<string, unknown>>;
      total?: number;
      cursor?: string | null;
      partial?: boolean;
      gaps?: Record<string, number>;
      coverage?: Record<string, unknown>;
      recurrences?: unknown[];
      experiments?: unknown[];
    };
    try {
      parsed = JSON.parse(res.stdout) as typeof parsed;
    } catch (err) {
      this.cliInfraErrors.push(`gbrain_query_parse_error: ${String(err).slice(0, 120)}`);
      const errOut = JSON.stringify({ ok: false, error: 'gbrain episodes query returned invalid JSON' });
      this.queryLog.push({
        tool: 'gbrain_episode_query',
        query: JSON.stringify({ ...params, view, limit }),
        returned_event_ids: [],
        returned_sha256: createHash('sha256').update(errOut).digest('hex'),
        latency_ms: res.latencyMs,
      });
      return errOut;
    }


    const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
    const compactedItems = rawItems.map((it) => compactGbrainItem(it));
    const returnedRawIds: string[] = [];
    for (const it of rawItems) {
      const handle = typeof it.event_id === 'string' ? it.event_id : '';
      if (handle) {
        returnedRawIds.push(this.snapshot.rawIdByHandle[handle] ?? handle);
      }
    }

    const payload: Record<string, unknown> = {
      view,
      total: parsed.total ?? compactedItems.length,
      returned: compactedItems.length,
      cursor: parsed.cursor ?? null,
      coverage: parsed.coverage ?? null,
      items: compactedItems,
    };
    if (Array.isArray(parsed.recurrences) && parsed.recurrences.length > 0) {
      payload.recurrences = parsed.recurrences;
    }
    if (Array.isArray(parsed.experiments) && parsed.experiments.length > 0) {
      payload.experiments = parsed.experiments;
    }
    if (parsed.partial) payload.partial = true;
    if (parsed.gaps && Object.keys(parsed.gaps).length > 0) payload.gaps = parsed.gaps;

    const serialized = JSON.stringify(payload, null, 2);
    this.queryLog.push({
      tool: 'gbrain_episode_query',
      query: JSON.stringify({ ...params, view, limit }),
      returned_event_ids: returnedRawIds,
      returned_sha256: createHash('sha256').update(serialized).digest('hex'),
      latency_ms: res.latencyMs,
    });
    return serialized;
  }

  /**
   * Verifies zero probe write-back into the isolated trial PGLite database:
   * checks that the probe nonce does not appear anywhere in the trial home
   * and that the episode count remains identical to the cutoff snapshot.
   */
  /**
   * Verifies zero probe write-back into BOTH the isolated per-trial PGLite copy AND the
   * immutable shared per-checkpoint snapshot. Distinguishes CLI/parse infrastructure failures
   * from actual probe contamination so an infra error never leaks temp dirs or mislabels contamination.
   */
  verifyNoProbeContamination(probeNonce: string): { clean: boolean; infraError: string | null } {
    if (this.cleanedUp) return { clean: true, infraError: null };
    try {
      // 1. Assert the shared per-checkpoint snapshot itself was never touched.
      const currentSnapshotDigest = hashDirectoryContents(this.snapshot.snapshotHomeDir).sha256;
      if (currentSnapshotDigest !== this.snapshot.snapshotDigest) {
        return { clean: false, infraError: null };
      }
      // 2. Assert the probe nonce never leaked into the isolated trial PGLite home.
      const scan = hashDirectoryContents(this.trialHomeDir);
      if (scan.containsNeedle(probeNonce)) {
        return { clean: false, infraError: null };
      }
      // 3. Assert episode count in the isolated trial DB remains identical to the snapshot.
      const statusR = runIsolatedGbrainCli(this.snapshot.gbrainDir, this.trialHomeDir, [
        'episodes',
        'status',
        '--source',
        this.snapshot.sourceId,
        '--project',
        this.snapshot.project,
        '--json',
      ]);
      if (statusR.exitCode !== 0) {
        const msg = `gbrain_status_exit_${statusR.exitCode}: ${(statusR.stderr || statusR.stdout).trim().slice(0, 140)}`;
        this.cliInfraErrors.push(msg);
        return { clean: true, infraError: msg };
      }
      let st: { count?: number };
      try {
        st = JSON.parse(statusR.stdout) as { count?: number };
      } catch (err) {
        const msg = `gbrain_status_parse_error: ${String(err).slice(0, 120)}`;
        this.cliInfraErrors.push(msg);
        return { clean: true, infraError: msg };
      }
      return { clean: st.count === this.snapshot.committedCount, infraError: null };
    } catch (err) {
      const msg = `gbrain_contamination_check_error: ${String(err).slice(0, 140)}`;
      this.cliInfraErrors.push(msg);
      return { clean: true, infraError: msg };
    }
  }

  cleanup(): void {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    rmSync(this.trialHomeDir, { recursive: true, force: true });
  }
}

export const GBRAIN_EPISODE_QUERY_TOOL_SCHEMA = {
  name: 'gbrain_episode_query',
  description:
    'Query structured organizational engineering episodes in gbrain (incidents, independent check-stream verifications, contradictions, applicability expirations, corrections, skill revisions). Views: "timeline" (chronological events), "search" (exact lowercase hyphenated token match via `term` or `tool`), "event" (full projection for one `event` handle such as "e52", including verification_state, disputed, contradicting_event_ids, supporting_event_ids, applicability_status), "tree" (causal parent/child tree from `event` or `run`), and "recurrence" (repeated failure patterns).',
  input_schema: {
    type: 'object',
    properties: {
      view: {
        type: 'string',
        enum: ['timeline', 'tree', 'search', 'event', 'recurrence'],
        description: 'Episode projection view to query.',
      },
      term: {
        type: 'string',
        description: 'Exact indexed lowercase token to filter by (e.g. tool name, test_id, objective, hypothesis, applicability condition, or event handle).',
      },
      tool: {
        type: 'string',
        description: 'Exact tool or service token filter (lowercase hyphenated identifier).',
      },
      event: {
        type: 'string',
        description: 'Specific event handle (e.g. "e21") for view="event" or view="tree".',
      },
      run: {
        type: 'string',
        description: 'Specific run handle (e.g. "r1") for view="tree" or filtering.',
      },
      skill: {
        type: 'string',
        description: 'Exact skill_id token filter.',
      },
      revision: {
        type: 'string',
        description: 'Exact skill revision or commit filter.',
      },
      outcome: {
        type: 'string',
        description: 'Outcome status filter (e.g. "ok", "failed", "error", "passed", "discarded").',
      },
      cursor: {
        type: 'string',
        description: 'Pagination cursor returned by a previous query.',
      },
      limit: {
        type: 'number',
        description: 'Maximum rows to return (1..50, default 25).',
      },
    },
    required: ['view'],
  },
} as const;
