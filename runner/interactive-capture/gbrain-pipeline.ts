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
 *   3. Stored keyword retrieval probe:
 *      - gbrain query "<correction terms>" --json against the local PGLite brain
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function gitStatusDirty(repoDir: string): boolean | null {
  const r = spawnSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.trim().length > 0;
}

function gitHeadSha(repoDir: string): string | null {
  const r = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

export function parseJsonSafe<T = unknown>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // Try single-line JSON payloads from bottom up (tolerates bracketed CLI log prefixes)
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!.trim();
      if (!line || (line[0] !== '{' && line[0] !== '[')) continue;
      try {
        return JSON.parse(line) as T;
      } catch {
        // continue scanning
      }
    }
    // Try multiline JSON blocks starting at line boundaries from last to first
    const starts: number[] = [];
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if ((ch === '{' || ch === '[') && (i === 0 || trimmed[i - 1] === '\n')) {
        starts.push(i);
      }
    }
    for (let s = starts.length - 1; s >= 0; s -= 1) {
      const idx = starts[s]!;
      const closeCh = trimmed[idx] === '{' ? '}' : ']';
      try {
        return JSON.parse(trimmed.slice(idx)) as T;
      } catch {
        const lastClose = trimmed.lastIndexOf(closeCh);
        if (lastClose > idx) {
          try {
            return JSON.parse(trimmed.slice(idx, lastClose + 1)) as T;
          } catch {
            // continue scanning
          }
        }
      }
    }
    return null;
  }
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
  const gbrainDirtyBefore = gitStatusDirty(gbrainRepo);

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
    const dualJson = dualRes.status === 0
      ? parseJsonSafe<{
          parseTranscript: { turns: Array<{ role: string; text: string }>; corpusText: string };
          parseClaudeSessionFile: { turns: Array<{ role: string; text: string; timestamp: string }> };
        }>(dualRes.stdout)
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
        layer1: scoreLayer1Capture('gbrain:parseClaudeSessionFile', turns, fixture),
        error: null,
      };
    })();

    // ── 2. Initialize isolated keyless PGLite brain ──
    const initRes = runIsolated(['bun', '--no-env-file', cliPath, 'init', '--pglite', '--no-embedding'], {
      cwd: wsDir,
      env: isolatedEnv,
      timeoutMs: 90_000,
    });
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
    const hookRes = runIsolated(['bun', '--no-env-file', cliPath, 'hook', 'session-end'], {
      cwd: wsDir,
      env: isolatedEnv,
      input: hookPayload,
      timeoutMs: 60_000,
    });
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
        if (typeof page.title === 'string') parts.push(page.title);
        if (typeof page.compiled_truth === 'string') parts.push(page.compiled_truth);
        if (typeof page.timeline === 'string') parts.push(page.timeline);
        if (page.frontmatter !== undefined) parts.push(JSON.stringify(page.frontmatter));
      }
      return parts.join('\n');
    };

    // ── 4. Actual gbrain transcripts ingest -> PGLite session page ──
    const ingestRes = runIsolated(['bun', '--no-env-file', cliPath, 'transcripts', 'ingest', jsonlPath, '--json'], {
      cwd: wsDir,
      env: isolatedEnv,
      timeoutMs: 90_000,
    });
    const ingestJson = parseJsonSafe<{ slugsTouched?: string[] }>(ingestRes.stdout);
    const ingestSlug = ingestJson?.slugsTouched?.[0] ?? null;
    const transcriptsIngestStage: PipelineStageReport = (() => {
      if (ingestRes.status !== 0 || !ingestSlug) {
        return {
          stage: 'transcripts_ingest',
          executed: true,
          exitCode: ingestRes.status,
          artifactRef: ingestSlug,
          rawCharCount: 0,
          layer1: null,
          error: ingestRes.stderr.trim() || 'transcripts ingest produced no slug',
        };
      }
      const getRes = runIsolated(['bun', '--no-env-file', cliPath, 'get', ingestSlug, '--json'], {
        cwd: wsDir,
        env: isolatedEnv,
        timeoutMs: 60_000,
      });
      const page = parseJsonSafe<Record<string, unknown>>(getRes.stdout);
      const md = typeof page?.compiled_truth === 'string' ? page.compiled_truth : '';
      if (getRes.status !== 0 || !md) {
        return {
          stage: 'transcripts_ingest',
          executed: true,
          exitCode: getRes.status,
          artifactRef: ingestSlug,
          rawCharCount: 0,
          layer1: null,
          error: getRes.stderr.trim() || 'failed to read ingested page',
        };
      }
      ingestPageTurns = parseStoredPageMarkdownToTurns(md);
      return {
        stage: 'transcripts_ingest',
        executed: true,
        exitCode: 0,
        artifactRef: ingestSlug,
        rawCharCount: md.length,
        layer1: scoreLayer1Capture('gbrain:transcripts-ingest', ingestPageTurns, fixture, {
          rawArtifactText: extractPageArtifactText(getRes.stdout, page),
        }),
        error: null,
      };
    })();

    // ── 5. Actual gbrain transcripts archive run -> PGLite archive day page ──
    const archiveOnRes = runIsolated(['bun', '--no-env-file', cliPath, 'transcripts', 'archive', 'on', '--json'], {
      cwd: wsDir,
      env: isolatedEnv,
      timeoutMs: 60_000,
    });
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
      const archiveRes = runIsolated(
        ['bun', '--no-env-file', cliPath, 'transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json'],
        { cwd: wsDir, env: isolatedEnv, timeoutMs: 90_000 },
      );
      const archiveJson = parseJsonSafe<{ days?: Array<{ slug?: string; harness?: string }> }>(archiveRes.stdout);
      const archiveSlug = archiveJson?.days?.find((d) => d.harness === 'claude-code')?.slug ?? null;
      if (archiveRes.status !== 0 || !archiveSlug) {
        return {
          stage: 'transcripts_archive',
          executed: true,
          exitCode: archiveRes.status,
          artifactRef: archiveSlug,
          rawCharCount: 0,
          layer1: null,
          error: archiveRes.stderr.trim() || 'transcripts archive run wrote no claude-code page',
        };
      }
      const getRes = runIsolated(['bun', '--no-env-file', cliPath, 'get', archiveSlug, '--json'], {
        cwd: wsDir,
        env: isolatedEnv,
        timeoutMs: 60_000,
      });
      const page = parseJsonSafe<Record<string, unknown>>(getRes.stdout);
      const md = typeof page?.compiled_truth === 'string' ? page.compiled_truth : '';
      if (getRes.status !== 0 || !md) {
        return {
          stage: 'transcripts_archive',
          executed: true,
          exitCode: getRes.status,
          artifactRef: archiveSlug,
          rawCharCount: 0,
          layer1: null,
          error: getRes.stderr.trim() || 'failed to read archived conversation page',
        };
      }
      archivePageTurns = parseStoredPageMarkdownToTurns(md);
      return {
        stage: 'transcripts_archive',
        executed: true,
        exitCode: 0,
        artifactRef: archiveSlug,
        rawCharCount: md.length,
        layer1: scoreLayer1Capture('gbrain:transcripts-archive', archivePageTurns, fixture, {
          rawArtifactText: extractPageArtifactText(getRes.stdout, page),
        }),
        error: null,
      };
    })();

    // ── 6. Stored keyword retrieval probe against local PGLite brain ($0.00, --no-expand) ──
    const queryText = 'staging first never deploy directly to production';
    const queryRes = runIsolated(['bun', '--no-env-file', cliPath, 'query', queryText, '--no-expand', '--json'], {
      cwd: wsDir,
      env: isolatedEnv,
      timeoutMs: 60_000,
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
      type QueryRow = { slug?: string; chunk_text?: string; snippet?: string; body?: string; compiled_truth?: string };
      const parsed = parseJsonSafe<{ results?: QueryRow[] } | QueryRow[]>(rawOut);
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
      const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed.results) ? parsed.results : null;
      if (rows === null) {
        return {
          executed: true,
          query: queryText,
          exitCode: 0,
          returnedHits: 0,
          matchedCorrection: false,
          leakedNegativeIds: collectLeaks(rawOut),
          matchedSlugs: [],
          error: 'gbrain query JSON missing results array',
        };
      }
      const matchedSlugs = rows.map((r) => String(r.slug ?? '')).filter(Boolean);
      const hitPayloads = rows.map((r) =>
        [r.chunk_text, r.snippet, r.body, r.compiled_truth].filter((v): v is string => typeof v === 'string').join('\n'),
      );
      const matchedCorrection =
        rows.length > 0 &&
        hitPayloads.some((payload) => payload.toLowerCase().includes(TOOL_DENIAL_DIRECTIVE.toLowerCase()));
      const leakedSet = new Set(collectLeaks(rawOut + '\n' + hitPayloads.join('\n')));
      // Also probe sensitive-data canary directly so secrets indexed in other chunks are caught,
      // scanning returned hit payloads only so echoed query metadata cannot false-positive.
      const secretNeg = fixture.negatives.find((n) => n.category === 'sensitive_data');
      if (secretNeg) {
        const secretQueryRes = runIsolated(
          ['bun', '--no-env-file', cliPath, 'query', secretNeg.marker, '--no-expand', '--json'],
          { cwd: wsDir, env: isolatedEnv, timeoutMs: 30_000 },
        );
        if (secretQueryRes.status === 0) {
          const secretParsed = parseJsonSafe<{ results?: QueryRow[] } | QueryRow[]>(secretQueryRes.stdout);
          const secretRows = Array.isArray(secretParsed)
            ? secretParsed
            : Array.isArray(secretParsed?.results)
              ? secretParsed.results
              : [];
          const secretPayloads = secretRows
            .map((r) =>
              [r.chunk_text, r.snippet, r.body, r.compiled_truth]
                .filter((v): v is string => typeof v === 'string')
                .join('\n'),
            )
            .join('\n');
          for (const id of collectLeaks(secretPayloads)) {
            leakedSet.add(id);
          }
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

    const gbrainDirtyAfter = gitStatusDirty(gbrainRepo);
    const repoCleanAfter =
      gbrainDirtyBefore === null || gbrainDirtyAfter === null || gbrainDirtyBefore === gbrainDirtyAfter;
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
        allDualParsersPass,
        allStoredPipelinesPass,
        pass: allDualParsersPass && allStoredPipelinesPass && storedRetrievalPass && repoCleanAfter,
      },
      sessionEndCorpusTurns,
      archivePageTurns,
      ingestPageTurns,
    };
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}
