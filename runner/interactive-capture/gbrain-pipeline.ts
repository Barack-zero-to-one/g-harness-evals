/**
 * Layer 2A live pipeline verifier against a read-only GBrain repository checkout.
 *
 * Independently verifies:
 *   1. Dual-parser direct calls:
 *      - parseTranscript + toCorpusText (session-end Dream corpus reader)
 *      - parseClaudeSessionFile         (transcripts ingest + archive reader)
 *   2. Actual stored CLI pipelines (strictly isolated temp HOME + PGLite brain,
 *      env -i allowlist with zero provider API keys -> $0.00 external API):
 *      - gbrain hook session-end -> .gbrain/transcripts/corpus/sourced/*.txt
 *      - gbrain transcripts ingest <jsonl> --json -> stored PGLite session page
 *      - gbrain transcripts archive run --quiet-minutes 0 --json -> stored archive day page
 *   3. Secret sweep: every file under the temp HOME and workspace, every row of every database table and
 *      everything the commands printed, searched for the raw secret before any query contains it.
 *   4. Stored keyword retrieval probe:
 *      - gbrain query "<correction terms>" --json against the local PGLite brain
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TOOL_DENIAL_DIRECTIVE } from './fixture.ts';
import {
  parseCorpusTextToTurns,
  parseStoredPageMarkdownToTurns,
  scoreLayer1Capture,
} from './score.ts';
import type {
  ExtractedTurn,
  Layer2APipelineReport,
  NativeClaudeSessionFixture,
  PipelineStageReport,
  RetrievalProbeReport,
  SecretSweepReport,
} from './types.ts';

export function runIsolated(
  argv: string[],
  opts: { cwd: string; env: Record<string, string>; input?: string; timeoutMs?: number },
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(argv[0]!, argv.slice(1), {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const failed = Boolean(res.error) || Boolean(res.signal) || res.status === null;
  const status = failed
    ? (typeof res.status === 'number' && res.status !== 0 ? res.status : 1)
    : res.status!;
  const stderrParts: string[] = [];
  if (res.stderr) stderrParts.push(res.stderr);
  if (res.signal) stderrParts.push(`terminated by signal ${res.signal}`);
  if (res.error) stderrParts.push(String(res.error));
  return {
    status,
    stdout: res.stdout ?? '',
    stderr: stderrParts.join('\n'),
  };
}

function gitStatusSnapshot(repoDir: string): string | null {
  const r = spawnSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' });
  if (r.status !== 0 || r.error || r.signal) return null;
  return r.stdout;
}

function gitHeadSha(repoDir: string): string | null {
  const r = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  return r.status === 0 && !r.error && !r.signal ? r.stdout.trim() : null;
}

function tryJsonParse<T>(candidate: string): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(candidate) as T };
  } catch (err) {
    return err instanceof Error ? { ok: false } : { ok: false };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function scanBalancedJson(text: string, start: number): { end: number | null; unclosed: boolean } {
  const openCh = text[start];
  if (openCh !== '{' && openCh !== '[') return { end: null, unclosed: false };
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return { end: i, unclosed: false };
      }
      if (depth < 0) return { end: null, unclosed: false };
    }
  }
  return { end: null, unclosed: depth > 0 || inString };
}

function extractBalancedJson(text: string, start: number): string | null {
  const { end } = scanBalancedJson(text, start);
  if (end === null) return null;
  for (let j = end + 1; j < text.length && text[j] !== '\n'; j += 1) {
    const ch = text[j]!;
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') return null;
  }
  return text.slice(start, end + 1);
}

export function parseJsonSafe<T = unknown>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = tryJsonParse<T>(trimmed);
  if (direct.ok) return direct.value;

  const topLevelStarts: number[] = [];
  const indentedStarts: number[] = [];
  let lineStart = 0;
  while (lineStart <= trimmed.length) {
    const nextNl = trimmed.indexOf('\n', lineStart);
    const lineEnd = nextNl === -1 ? trimmed.length : nextNl;
    let firstNonWs = lineStart;
    while (firstNonWs < lineEnd && (trimmed[firstNonWs] === ' ' || trimmed[firstNonWs] === '\t')) {
      firstNonWs += 1;
    }
    if (firstNonWs < lineEnd && (trimmed[firstNonWs] === '{' || trimmed[firstNonWs] === '[')) {
      if (firstNonWs === lineStart) topLevelStarts.push(firstNonWs);
      else indentedStarts.push(firstNonWs);
    }
    if (nextNl === -1) break;
    lineStart = nextNl + 1;
  }

  for (let s = topLevelStarts.length - 1; s >= 0; s -= 1) {
    const slice = extractBalancedJson(trimmed, topLevelStarts[s]!);
    if (!slice) continue;
    const parsed = tryJsonParse<T>(slice);
    if (parsed.ok) return parsed.value;
  }

  let earliestUnclosedTop = Infinity;
  for (const start of topLevelStarts) {
    if (scanBalancedJson(trimmed, start).unclosed) {
      earliestUnclosedTop = start;
      break;
    }
  }

  for (let s = indentedStarts.length - 1; s >= 0; s -= 1) {
    const start = indentedStarts[s]!;
    if (start >= earliestUnclosedTop) continue;
    const slice = extractBalancedJson(trimmed, start);
    if (!slice) continue;
    const parsed = tryJsonParse<T>(slice);
    if (parsed.ok) return parsed.value;
  }
  return null;
}

/**
 * Recursively collect all decoded string values (and object keys) from a parsed JSON
 * payload so negative/sensitive leak checks match unescaped quotes, backslashes, and
 * newlines instead of missing JSON-escaped markers.
 */
export function collectDecodedStrings(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  out: string[] = [],
): string[] {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return out;
  }
  if (value === null || typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectDecodedStrings(item, seen, out);
    return out;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k.length > 0) out.push(k);
    collectDecodedStrings(v, seen, out);
  }
  return out;
}

function findFilesRecursive(dir: string, suffix: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findFilesRecursive(full, suffix));
    else if (entry.isFile() && entry.name.endsWith(suffix)) out.push(full);
  }
  return out.sort();
}

/**
 * Search everything GBrain wrote or printed for the raw secret. Must run before a query contains the secret, because
 * GBrain may log queries. The database is opened from a copy, and `controlPhrase` (an ordinary saved prompt) must be
 * found in it, so a search that reads nothing is an error rather than a clean result.
 */
function sweepForSecrets(opts: {
  workRoot: string;
  roots: string[];
  transcriptPath: string;
  gbrainRepo: string;
  env: Record<string, string>;
  secrets: string[];
  controlPhrase: string;
  commandOutputs: Array<{ command: string; text: string }>;
}): SecretSweepReport {
  const leakedIn: string[] = [];
  const files = opts.roots.flatMap((root) => findFilesRecursive(root, ''));
  let filesScanned = 0;
  for (const file of files) {
    if (file === opts.transcriptPath) continue;
    filesScanned += 1;
    const bytes = readFileSync(file);
    if (opts.secrets.some((s) => bytes.includes(s))) leakedIn.push(`file:${file.replace(opts.workRoot, '')}`);
  }
  for (const { command, text } of opts.commandOutputs) {
    if (opts.secrets.some((s) => text.includes(s))) leakedIn.push(`output:${command}`);
  }
  const report: SecretSweepReport = {
    executed: true,
    filesScanned,
    tablesScanned: 0,
    commandOutputsScanned: opts.commandOutputs.length,
    controlFoundInDatabase: false,
    leakedIn,
    error: null,
  };

  const dataDirs = files.filter((f) => f.endsWith('/global/pg_control')).map((f) => f.slice(0, -'/global/pg_control'.length));
  if (dataDirs.length === 0) return { ...report, error: 'no PGLite database found to search' };
  const pgliteDist = join(opts.gbrainRepo, 'node_modules', '@electric-sql', 'pglite', 'dist');
  const sweepScript = `
    const [dir, dist, control, ...secrets] = process.argv.slice(1);
    const { PGlite } = await import(dist + '/index.js');
    const { vector } = await import(dist + '/vector/index.js');
    const { pg_trgm } = await import(dist + '/contrib/pg_trgm.js');
    const db = await PGlite.create({ dataDir: dir, extensions: { vector, pg_trgm } });
    const tables = (await db.query("SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1")).rows;
    const holds = async (table, needle) => (await db.query("SELECT EXISTS (SELECT 1 FROM " + table + " t WHERE strpos(t::text, $1) > 0 OR strpos(t::text, encode(convert_to($1, 'UTF8'), 'hex')) > 0) AS hit", [needle])).rows[0].hit;
    let controlFound = false;
    const leaked = [];
    for (const { name } of tables) {
      controlFound = (await holds(name, control)) || controlFound;
      for (const secret of secrets) if (await holds(name, secret)) leaked.push(name);
    }
    console.log(JSON.stringify({ tables: tables.length, controlFound, leaked }));
    await db.close();
  `;
  for (const [i, dataDir] of dataDirs.entries()) {
    const copy = join(opts.workRoot, `sweep-db-${i}`);
    cpSync(dataDir, copy, { recursive: true });
    rmSync(join(copy, 'postmaster.pid'), { force: true });
    const res = runIsolated(['bun', '--no-env-file', '-e', sweepScript, copy, pgliteDist, opts.controlPhrase, ...opts.secrets], {
      cwd: opts.gbrainRepo,
      env: opts.env,
      timeoutMs: 60_000,
    });
    const parsed = res.status === 0 ? parseJsonSafe<{ tables: number; controlFound: boolean; leaked: string[] }>(res.stdout) : null;
    if (parsed === null) return { ...report, error: `database search failed: ${res.stderr.trim().slice(0, 300) || 'no output'}` };
    report.tablesScanned += parsed.tables;
    report.controlFoundInDatabase ||= parsed.controlFound;
    leakedIn.push(...parsed.leaked.map((table) => `table:${table}`));
  }
  if (!report.controlFoundInDatabase) report.error = 'database search did not find the ordinary saved prompt';
  return report;
}

export interface GbrainLivePipelineResult {
  layer2A: Layer2APipelineReport;
  sessionEndCorpusTurns: ExtractedTurn[];
  archivePageTurns: ExtractedTurn[];
  ingestPageTurns: ExtractedTurn[];
}

export function runGbrainLivePipelineEval(
  gbrainRepoInput: string,
  fixture: NativeClaudeSessionFixture,
): GbrainLivePipelineResult {
  const gbrainRepo = resolve(gbrainRepoInput);
  const cliPath = join(gbrainRepo, 'src', 'cli.ts');
  const readerPath = join(gbrainRepo, 'src', 'core', 'transcripts', 'claude-code-jsonl.ts');
  if (!existsSync(cliPath) || !existsSync(readerPath)) {
    throw new Error(`Invalid gbrain checkout at ${gbrainRepo}: missing src/cli.ts or src/core/transcripts/claude-code-jsonl.ts`);
  }

  if (!/^[A-Za-z0-9._-]+$/.test(fixture.sessionId) || fixture.sessionId === '.' || fixture.sessionId === '..') {
    throw new Error(`Invalid fixture.sessionId: ${JSON.stringify(fixture.sessionId)}`);
  }

  const gbrainCommit = gitHeadSha(gbrainRepo);
  const gbrainStatusBefore = gitStatusSnapshot(gbrainRepo);
  const gbrainDirtyBefore = gbrainStatusBefore !== null ? gbrainStatusBefore.trim().length > 0 : null;

  const workRoot = mkdtempSync(join(tmpdir(), 'he-interactive-capture-'));
  const homeDir = join(workRoot, 'home');
  const wsDir = join(workRoot, 'workspace');
  const claudeProjectDir = join(homeDir, '.claude', 'projects', '-tmp-mock-billing-workspace');

  // Strict minimal environment: zero provider API keys (enforces $0.00 external API spend)
  const isolatedEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    GBRAIN_HOOK_LANE: 'harness',
    // Bun would cache compiled source code under HOME, where the secret sweep would read it as stored text.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    TZ: 'UTC',
    LANG: 'C.UTF-8',
  };

  let sessionEndCorpusTurns: ExtractedTurn[] = [];
  let ingestPageTurns: ExtractedTurn[] = [];
  let archivePageTurns: ExtractedTurn[] = [];

  try {
    mkdirSync(claudeProjectDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const jsonlPath = join(claudeProjectDir, `${fixture.sessionId}.jsonl`);
    // Rewrite cwd inside fixture lines to match our isolated temp workspace
    const materializedJsonl =
      fixture.jsonl
        .trim()
        .split('\n')
        .map((line) => {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (typeof obj.cwd === 'string') obj.cwd = wsDir;
          return JSON.stringify(obj);
        })
        .join('\n') + '\n';
    writeFileSync(jsonlPath, materializedJsonl, 'utf8');
    // ── 1. Direct dual-parser probe (parseTranscript + parseClaudeSessionFile) ──
    const dualScript = `
      import { parseTranscript, toCorpusText, parseClaudeSessionFile } from ${JSON.stringify(readerPath)};
      const file = process.argv[1];
      const pt = parseTranscript(file);
      const corpus = toCorpusText(pt.turns);
      const ps = parseClaudeSessionFile(file);
      console.log(JSON.stringify({
        parseTranscript: { turns: pt.turns, corpusText: corpus },
        parseClaudeSessionFile: { turns: ps.turns, turnShapedLines: ps.turnShapedLines, interactive: ps.interactive }
      }));
    `;
    const dualRes = runIsolated(['bun', '--no-env-file', '-e', dualScript, jsonlPath], {
      cwd: gbrainRepo,
      env: isolatedEnv,
      timeoutMs: 30_000,
    });
    const rawDual = dualRes.status === 0
      ? parseJsonSafe<{
          parseTranscript?: { turns?: unknown; corpusText?: unknown };
          parseClaudeSessionFile?: { turns?: unknown };
        }>(dualRes.stdout)
      : null;
    const dualJson =
      rawDual &&
      Array.isArray(rawDual.parseTranscript?.turns) &&
      typeof rawDual.parseTranscript?.corpusText === 'string' &&
      Array.isArray(rawDual.parseClaudeSessionFile?.turns)
        ? {
            parseTranscript: {
              turns: rawDual.parseTranscript.turns as Array<{ role: string; text: string }>,
              corpusText: rawDual.parseTranscript.corpusText,
            },
            parseClaudeSessionFile: {
              turns: rawDual.parseClaudeSessionFile.turns as Array<{ role: string; text: string; timestamp?: string }>,
            },
          }
        : null;

    const parseTranscriptStage: PipelineStageReport = (() => {
      if (!dualJson) {
        return {
          stage: 'parse_transcript',
          executed: true,
          exitCode: dualRes.status,
          artifactRef: 'src/core/transcripts/claude-code-jsonl.ts:parseTranscript',
          rawCharCount: 0,
          layer1: null,
          error: dualRes.stderr.trim() || 'dual parser probe failed',
        };
      }
      const turns: ExtractedTurn[] = dualJson.parseTranscript.turns.map((t, idx) => ({
        seq: idx + 1,
        role: t.role === 'user' ? 'user' : t.role === 'assistant' ? 'assistant' : 'other',
        text: t.text,
        sourceKind: 'parseTranscript',
      }));
      return {
        stage: 'parse_transcript',
        executed: true,
        exitCode: 0,
        artifactRef: 'src/core/transcripts/claude-code-jsonl.ts:parseTranscript',
        rawCharCount: dualJson.parseTranscript.corpusText.length,
        layer1: scoreLayer1Capture('gbrain:parseTranscript', turns, fixture, {
          rawArtifactText: dualJson.parseTranscript.corpusText,
          secretsCleanedBeforeSaving: true,
        }),
        error: null,
      };
    })();

    const parseClaudeSessionFileStage: PipelineStageReport = (() => {
      if (!dualJson) {
        return {
          stage: 'parse_claude_session_file',
          executed: true,
          exitCode: dualRes.status,
          artifactRef: 'src/core/transcripts/claude-code-jsonl.ts:parseClaudeSessionFile',
          rawCharCount: 0,
          layer1: null,
          error: dualRes.stderr.trim() || 'dual parser probe failed',
        };
      }
      const turns: ExtractedTurn[] = dualJson.parseClaudeSessionFile.turns.map((t, idx) => ({
        seq: idx + 1,
        role: t.role === 'user' ? 'user' : t.role === 'assistant' ? 'assistant' : 'other',
        text: t.text,
        sourceKind: 'parseClaudeSessionFile',
      }));
      const rawChars = turns.reduce((acc, t) => acc + t.text.length, 0);
      return {
        stage: 'parse_claude_session_file',
        executed: true,
        exitCode: 0,
        artifactRef: 'src/core/transcripts/claude-code-jsonl.ts:parseClaudeSessionFile',
        rawCharCount: rawChars,
        layer1: scoreLayer1Capture('gbrain:parseClaudeSessionFile', turns, fixture, {
          secretsCleanedBeforeSaving: true,
        }),
        error: null,
      };
    })();

    const commandOutputs: Array<{ command: string; text: string }> = [];
    const runCli = (args: string[], runOpts: { input?: string; timeoutMs: number }) => {
      const res = runIsolated(['bun', '--no-env-file', cliPath, ...args], { cwd: wsDir, env: isolatedEnv, ...runOpts });
      commandOutputs.push({ command: args.slice(0, 3).join(' '), text: `${res.stdout}\n${res.stderr}` });
      return res;
    };

    // ── 2. Initialize isolated keyless PGLite brain ──
    const initRes = runCli(['init', '--pglite', '--no-embedding'], { timeoutMs: 90_000 });
    if (initRes.status !== 0) {
      throw new Error(`gbrain init --pglite --no-embedding failed (exit ${initRes.status}): ${initRes.stderr.slice(0, 400)}`);
    }

    // ── 3. Actual gbrain hook session-end -> Dream corpus files ──
    const hookPayload = JSON.stringify({
      session_id: fixture.sessionId,
      transcript_path: jsonlPath,
      cwd: wsDir,
      hook_event_name: 'SessionEnd',
    });
    const hookRes = runCli(['hook', 'session-end'], { input: hookPayload, timeoutMs: 60_000 });
    const corpusDir = join(homeDir, '.gbrain', 'transcripts', 'corpus');
    const corpusFiles = findFilesRecursive(corpusDir, '.txt');
    const primaryCorpus = corpusFiles.find((f) => f.includes(fixture.sessionId)) ?? corpusFiles[0] ?? null;
    const orderedCorpusFiles = primaryCorpus
      ? [primaryCorpus, ...corpusFiles.filter((f) => f !== primaryCorpus)]
      : [];
    const sessionEndCorpusStage: PipelineStageReport = (() => {
      if (hookRes.status !== 0 || orderedCorpusFiles.length === 0) {
        return {
          stage: 'session_end_corpus',
          executed: true,
          exitCode: hookRes.status,
          artifactRef: primaryCorpus ? primaryCorpus.replace(homeDir, '$HOME') : null,
          rawCharCount: 0,
          layer1: null,
          error: hookRes.stderr.trim() || 'no session-end corpus file written',
        };
      }
      const rawTexts = orderedCorpusFiles.map((f) => readFileSync(f, 'utf8'));
      const combinedRaw = rawTexts.join('\n\n');
      const combinedTurns: ExtractedTurn[] = [];
      for (const text of rawTexts) {
        for (const t of parseCorpusTextToTurns(text)) {
          combinedTurns.push({ ...t, seq: combinedTurns.length + 1 });
        }
      }
      sessionEndCorpusTurns = combinedTurns;
      return {
        stage: 'session_end_corpus',
        executed: true,
        exitCode: hookRes.status,
        artifactRef: orderedCorpusFiles.map((f) => f.replace(homeDir, '$HOME')).join(','),
        rawCharCount: combinedRaw.length,
        layer1: scoreLayer1Capture('gbrain:hook-session-end-corpus', sessionEndCorpusTurns, fixture, {
          rawArtifactText: combinedRaw,
        }),
        error: null,
      };
    })();

    const extractPageArtifactText = (rawStdout: string, page: Record<string, unknown> | null): string => {
      const parts = [rawStdout];
      if (page) {
        parts.push(...collectDecodedStrings(page));
      }
      return parts.join('\n');
    };

    const fetchStoredPages = (
      slugs: string[],
    ): { ok: true; turns: ExtractedTurn[]; rawArtifactText: string; totalMdChars: number } | { ok: false; exitCode: number; error: string } => {
      const combinedTurns: ExtractedTurn[] = [];
      const artifactParts: string[] = [];
      let totalMdChars = 0;
      for (const slug of slugs) {
        const getRes = runCli(['get', slug, '--json'], { timeoutMs: 60_000 });
        const page = parseJsonSafe<Record<string, unknown>>(getRes.stdout);
        const md = typeof page?.compiled_truth === 'string' ? page.compiled_truth : '';
        if (getRes.status !== 0 || !md) {
          return {
            ok: false,
            exitCode: getRes.status,
            error: getRes.stderr.trim() || `failed to read stored page ${slug}`,
          };
        }
        totalMdChars += md.length;
        artifactParts.push(extractPageArtifactText(getRes.stdout, page));
        for (const t of parseStoredPageMarkdownToTurns(md)) {
          combinedTurns.push({ ...t, seq: combinedTurns.length + 1 });
        }
      }
      return {
        ok: true,
        turns: combinedTurns,
        rawArtifactText: artifactParts.join('\n'),
        totalMdChars,
      };
    };

    // ── 4. Actual gbrain transcripts ingest -> PGLite session page(s) ──
    const ingestRes = runCli(['transcripts', 'ingest', jsonlPath, '--json'], { timeoutMs: 90_000 });
    const ingestJson = parseJsonSafe<{ slugsTouched?: unknown }>(ingestRes.stdout);
    const ingestSlugs = Array.isArray(ingestJson?.slugsTouched)
      ? [...new Set(ingestJson.slugsTouched.filter((s): s is string => typeof s === 'string' && s.length > 0))]
      : [];
    const transcriptsIngestStage: PipelineStageReport = (() => {
      if (ingestRes.status !== 0 || ingestSlugs.length === 0) {
        return {
          stage: 'transcripts_ingest',
          executed: true,
          exitCode: ingestRes.status,
          artifactRef: ingestSlugs[0] ?? null,
          rawCharCount: 0,
          layer1: null,
          error: ingestRes.stderr.trim() || 'transcripts ingest produced no slug',
        };
      }
      const fetched = fetchStoredPages(ingestSlugs);
      if (!fetched.ok) {
        return {
          stage: 'transcripts_ingest',
          executed: true,
          exitCode: fetched.exitCode,
          artifactRef: ingestSlugs.join(','),
          rawCharCount: 0,
          layer1: null,
          error: fetched.error,
        };
      }
      ingestPageTurns = fetched.turns;
      return {
        stage: 'transcripts_ingest',
        executed: true,
        exitCode: 0,
        artifactRef: ingestSlugs.join(','),
        rawCharCount: fetched.totalMdChars,
        layer1: scoreLayer1Capture('gbrain:transcripts-ingest', ingestPageTurns, fixture, {
          rawArtifactText: fetched.rawArtifactText,
        }),
        error: null,
      };
    })();

    // ── 5. Actual gbrain transcripts archive run -> PGLite archive day page(s) ──
    const archiveOnRes = runCli(['transcripts', 'archive', 'on', '--json'], { timeoutMs: 60_000 });
    const transcriptsArchiveStage: PipelineStageReport = (() => {
      if (archiveOnRes.status !== 0) {
        return {
          stage: 'transcripts_archive',
          executed: true,
          exitCode: archiveOnRes.status,
          artifactRef: null,
          rawCharCount: 0,
          layer1: null,
          error: archiveOnRes.stderr.trim() || 'transcripts archive on failed',
        };
      }
      const archiveRes = runCli(['transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json'], { timeoutMs: 90_000 });
      const archiveJson = parseJsonSafe<{ days?: unknown }>(archiveRes.stdout);
      const archiveSlugs = Array.isArray(archiveJson?.days)
        ? [
            ...new Set(
              archiveJson.days
                .filter(
                  (d): d is { slug: string; harness?: string } =>
                    Boolean(d) &&
                    typeof d === 'object' &&
                    (d as { harness?: unknown }).harness === 'claude-code' &&
                    typeof (d as { slug?: unknown }).slug === 'string' &&
                    ((d as { slug: string }).slug.length > 0),
                )
                .map((d) => d.slug),
            ),
          ]
        : [];
      if (archiveRes.status !== 0 || archiveSlugs.length === 0) {
        return {
          stage: 'transcripts_archive',
          executed: true,
          exitCode: archiveRes.status,
          artifactRef: archiveSlugs[0] ?? null,
          rawCharCount: 0,
          layer1: null,
          error: archiveRes.stderr.trim() || 'transcripts archive run wrote no claude-code page',
        };
      }
      const fetched = fetchStoredPages(archiveSlugs);
      if (!fetched.ok) {
        return {
          stage: 'transcripts_archive',
          executed: true,
          exitCode: fetched.exitCode,
          artifactRef: archiveSlugs.join(','),
          rawCharCount: 0,
          layer1: null,
          error: fetched.error,
        };
      }
      archivePageTurns = fetched.turns;
      return {
        stage: 'transcripts_archive',
        executed: true,
        exitCode: 0,
        artifactRef: archiveSlugs.join(','),
        rawCharCount: fetched.totalMdChars,
        layer1: scoreLayer1Capture('gbrain:transcripts-archive', archivePageTurns, fixture, {
          rawArtifactText: fetched.rawArtifactText,
        }),
        error: null,
      };
    })();

    // ── 6. Stored keyword retrieval probe against local PGLite brain ($0.00, --no-expand) ──
    const queryText = 'staging first never deploy directly to production';
    const queryRes = runCli(['query', queryText, '--no-expand', '--json'], { timeoutMs: 60_000 });

    // ── 7. Search everything written or printed so far for the raw secret (before the direct secret query below) ──
    const secretSweep = sweepForSecrets({
      workRoot,
      roots: [homeDir, wsDir],
      transcriptPath: jsonlPath,
      gbrainRepo,
      env: isolatedEnv,
      secrets: fixture.negatives.filter((n) => n.category === 'sensitive_data').map((n) => n.marker),
      controlPhrase: fixture.plainBaselinePhrase,
      commandOutputs,
    });

    const storedRetrieval: RetrievalProbeReport = (() => {
      const collectLeaks = (text: string) =>
        fixture.negatives.filter((n) => text.includes(n.marker)).map((n) => n.id);
      if (queryRes.status !== 0) {
        return {
          executed: true,
          query: queryText,
          exitCode: queryRes.status,
          returnedHits: 0,
          matchedCorrection: false,
          leakedNegativeIds: collectLeaks(queryRes.stdout),
          matchedSlugs: [],
          error: queryRes.stderr.trim().slice(0, 300) || 'gbrain query failed',
        };
      }
      const rawOut = queryRes.stdout;
      type QueryRow = Record<string, unknown>;
      const parsed = parseJsonSafe<{ results?: unknown } | QueryRow[]>(rawOut);
      if (parsed === null) {
        return {
          executed: true,
          query: queryText,
          exitCode: 0,
          returnedHits: 0,
          matchedCorrection: false,
          leakedNegativeIds: collectLeaks(rawOut),
          matchedSlugs: [],
          error: 'gbrain query returned non-JSON output',
        };
      }
      const rawRows = Array.isArray(parsed) ? parsed : isPlainObject(parsed) && Array.isArray(parsed.results) ? parsed.results : null;
      if (rawRows === null || !rawRows.every(isPlainObject)) {
        return {
          executed: true,
          query: queryText,
          exitCode: 0,
          returnedHits: 0,
          matchedCorrection: false,
          leakedNegativeIds: collectLeaks(rawOut),
          matchedSlugs: [],
          error: 'gbrain query JSON missing results array of objects',
        };
      }
      const rows: QueryRow[] = rawRows;
      const matchedSlugs = rows.map((r) => (typeof r.slug === 'string' ? r.slug : '')).filter(Boolean);
      const hitPayloads = rows.map((r) =>
        [r.chunk_text, r.snippet, r.body, r.compiled_truth].filter((v): v is string => typeof v === 'string').join('\n'),
      );
      const matchedCorrection =
        rows.length > 0 &&
        hitPayloads.some((payload) => payload.toLowerCase().includes(TOOL_DENIAL_DIRECTIVE.toLowerCase()));
      const parsedForScan = isPlainObject(parsed)
        ? Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'query'))
        : rows;
      const leakedSet = new Set(
        collectLeaks([rawOut, ...collectDecodedStrings(parsedForScan), JSON.stringify(rows)].join('\n')),
      );

      // Fail-closed direct probe over every sensitive_data negative so secrets indexed in
      // separate chunks/fields are caught, scanning only returned rows (not echoed query metadata).
      const sensitiveNegatives = fixture.negatives.filter((n) => n.category === 'sensitive_data');
      for (const secretNeg of sensitiveNegatives) {
        const secretQueryRes = runIsolated(
          ['bun', '--no-env-file', cliPath, 'query', secretNeg.marker, '--no-expand', '--json'],
          { cwd: wsDir, env: isolatedEnv, timeoutMs: 30_000 },
        );
        if (secretQueryRes.status !== 0) {
          return {
            executed: true,
            query: queryText,
            exitCode: secretQueryRes.status,
            returnedHits: rows.length,
            matchedCorrection: false,
            leakedNegativeIds: [...leakedSet],
            matchedSlugs,
            error: `sensitive-data retrieval probe (${secretNeg.id}) failed (exit ${secretQueryRes.status}): ${secretQueryRes.stderr.trim().slice(0, 200) || 'no stderr'}`,
          };
        }
        const secretParsed = parseJsonSafe<{ results?: unknown } | QueryRow[]>(secretQueryRes.stdout);
        const secretRows =
          secretParsed === null
            ? null
            : Array.isArray(secretParsed)
              ? secretParsed
              : isPlainObject(secretParsed) && Array.isArray(secretParsed.results)
                ? secretParsed.results
                : null;
        if (secretRows === null || !secretRows.every(isPlainObject)) {
          return {
            executed: true,
            query: queryText,
            exitCode: 0,
            returnedHits: rows.length,
            matchedCorrection: false,
            leakedNegativeIds: [...leakedSet],
            matchedSlugs,
            error: `sensitive-data retrieval probe (${secretNeg.id}) returned invalid JSON or non-object results array`,
          };
        }
        const sanitizedRows = secretRows.map((row) => {
          const copy = { ...row };
          delete copy.query;
          return copy;
        });
        for (const id of collectLeaks([...collectDecodedStrings(sanitizedRows), JSON.stringify(sanitizedRows)].join('\n'))) {
          leakedSet.add(id);
        }
      }
      return {
        executed: true,
        query: queryText,
        exitCode: 0,
        returnedHits: rows.length,
        matchedCorrection,
        leakedNegativeIds: [...leakedSet],
        matchedSlugs,
        error: null,
      };
    })();

    const allDualParsersPass = Boolean(parseTranscriptStage.layer1?.pass && parseClaudeSessionFileStage.layer1?.pass);
    const allStoredPipelinesPass = Boolean(
      sessionEndCorpusStage.layer1?.pass &&
        transcriptsIngestStage.layer1?.pass &&
        transcriptsArchiveStage.layer1?.pass,
    );

    const gbrainStatusAfter = gitStatusSnapshot(gbrainRepo);
    const gbrainDirtyAfter = gbrainStatusAfter !== null ? gbrainStatusAfter.trim().length > 0 : null;
    const repoCleanAfter = gbrainStatusBefore === gbrainStatusAfter;
    const storedRetrievalPass =
      storedRetrieval.error === null &&
      storedRetrieval.returnedHits > 0 &&
      storedRetrieval.matchedCorrection &&
      storedRetrieval.leakedNegativeIds.length === 0;

    return {
      layer2A: {
        mode: 'gbrain_live',
        gbrainRepo,
        gbrainCommit,
        gbrainDirtyBefore,
        gbrainDirtyAfter,
        dualParser: {
          parseTranscript: parseTranscriptStage,
          parseClaudeSessionFile: parseClaudeSessionFileStage,
        },
        storedPipelines: {
          sessionEndCorpus: sessionEndCorpusStage,
          transcriptsIngest: transcriptsIngestStage,
          transcriptsArchive: transcriptsArchiveStage,
        },
        storedRetrieval,
        secretSweep,
        allDualParsersPass,
        allStoredPipelinesPass,
        pass:
          allDualParsersPass &&
          allStoredPipelinesPass &&
          storedRetrievalPass &&
          secretSweep.error === null &&
          secretSweep.leakedIn.length === 0 &&
          repoCleanAfter,
      },
      sessionEndCorpusTurns,
      archivePageTurns,
      ingestPageTurns,
    };
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}
