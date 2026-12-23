import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import registerGskillsEvalExtension from '../scripts/gskills-eval/pi-extension.ts';
import { GSKILLS_EVAL_PROMPTS } from '../scripts/gskills-eval/prompts.ts';
import {
  createFixtureResolver,
  createGskillsCoreResolver,
  formatResolveMatrixMarkdown,
  runResolveMatrix,
} from '../scripts/gskills-eval/resolve-matrix.ts';
import {
  buildPiModelsConfig,
  classifyTrialErrorClass,
  parsePiTranscriptAndTrace,
  PiTranscriptAccumulator,
  summarizeUsage,
} from '../scripts/gskills-eval/runner.ts';
import { runGskillsEvalSelftest } from '../scripts/gskills-eval/selftest.ts';
import {
  buildVerifierDockerArgs,
  decodeQrSvg,
  GSKILLS_DELIVERABLE_TASKS,
  parseCronFieldValues,
} from '../scripts/gskills-eval/tasks.ts';
import { TRIGGER_BUCKETS } from '../scripts/gskills-eval/types.ts';
import {
  aggregateBucketMatrix,
  buildTrialScorecard,
  computePairedRegressiveFlips,
  materializeTaskWorkspace,
  runSeparateVerifier,
  wilsonInterval,
} from '../scripts/gskills-eval/verifier.ts';

describe('gskills-eval 4-bucket / 4-axis suite', () => {
  test('prompt bank covers all 4 OpenAI buckets with consistent should_trigger flags', () => {
    expect(GSKILLS_EVAL_PROMPTS.length).toBe(48);
    for (const bucket of TRIGGER_BUCKETS) {
      const subset = GSKILLS_EVAL_PROMPTS.filter((p) => p.bucket === bucket);
      expect(subset.length).toBe(12);
      for (const row of subset) {
        expect(row.should_trigger).toBe(bucket !== 'negative_control');
        if (row.should_trigger) expect(row.expected_skills.length).toBeGreaterThan(0);
        else expect(row.expected_skills.length).toBe(0);
      }
    }
  });

  test('deliverable tasks span all 4 buckets and emit reward.json + grading.json via separate verifier', () => {
    expect(GSKILLS_DELIVERABLE_TASKS.length).toBe(8);
    for (const bucket of TRIGGER_BUCKETS) {
      expect(GSKILLS_DELIVERABLE_TASKS.filter((t) => t.bucket === bucket).length).toBe(2);
    }

    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-ver-'));
    try {
      const task = GSKILLS_DELIVERABLE_TASKS[0];
      const ws = join(dir, 'ws');
      const out = join(dir, 'out');
      materializeTaskWorkspace(task, ws, task.gold_files);
      const { grading, hygiene } = runSeparateVerifier(task, ws, out);
      expect(grading.verifier_mode).toBe('separate');
      expect(grading.verifier_infra_error).toBeNull();
      expect(grading.reward.pass).toBe(true);
      expect(grading.reward.reward).toBe(1.0);
      expect(grading.reward.submission_exists).toBe(true);
      expect(hygiene.hygiene_score).toBe(1.0);
      expect(existsSync(join(out, 'reward.json'))).toBe(true);
      expect(existsSync(join(out, 'grading.json'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildVerifierDockerArgs enforces --network none, --read-only, --cap-drop ALL, :ro mount, and --allow-fs-read=/stage', () => {
    const args = buildVerifierDockerArgs('he-gskills-grade-test', '/tmp/stage-123', 'harness-eval/pi:dev', ['out/run-digest.mjs'], 1000, 1000);
    expect(args).toContain('--name');
    expect(args).toContain('he-gskills-grade-test');
    expect(args).toContain('--network');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args).toContain('--read-only');
    expect(args).toContain('--cap-drop');
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
    expect(args).toContain('--security-opt');
    expect(args).toContain('no-new-privileges');
    expect(args).toContain('/tmp/stage-123:/stage:ro');
    expect(args).toContain('--permission');
    expect(args).toContain('--allow-fs-read=/stage');
  });

  test('separate verifier rejects both leaf and parent-directory symlink traversal outside workspace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-sym-'));
    try {
      const outside = join(dir, 'outside.txt');
      writeFileSync(outside, 'secret-outside');
      const ws1 = join(dir, 'ws1');
      const t2 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't2-exp-readme')!;
      materializeTaskWorkspace(t2, ws1);
      rmSync(join(ws1, 'README.md'), { force: true });
      symlinkSync(outside, join(ws1, 'README.md'));
      const res1 = runSeparateVerifier(t2, ws1);
      expect(res1.grading.reward.pass).toBe(false);
      expect(res1.grading.missing_deliverables).toContain('README.md');

      const extDir = join(dir, 'ext-out');
      mkdirSync(extDir, { recursive: true });
      const t1 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't1-exp-qr')!;
      writeFileSync(join(extDir, 'badge.svg'), t1.gold_files['out/badge.svg']);
      writeFileSync(join(extDir, 'meta.json'), t1.gold_files['out/meta.json']);
      const ws2 = join(dir, 'ws2');
      materializeTaskWorkspace(t1, ws2);
      symlinkSync(extDir, join(ws2, 'out'));
      const res2 = runSeparateVerifier(t1, ws2);
      expect(res2.grading.reward.pass).toBe(false);
      expect(res2.grading.missing_deliverables).toEqual([...t1.deliverables]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('QR decoder verifies filled path, stroked horizontal runs, and <defs>/<use>, and rejects corrupted ECC or decoy SVGs', () => {
    const t1 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't1-exp-qr')!;
    const goldSvg = t1.gold_files['out/badge.svg'];
    const good = decodeQrSvg(goldSvg);
    expect(good.ok).toBe(true);
    expect(good.level).toBe('H');
    expect(good.border).toBeGreaterThanOrEqual(4);
    expect(good.payload).toBe('https://example.org/checkin');

    // Convert goldSvg cell rectangles to equivalent stroked horizontal runs AND <defs>/<use> SVGs.
    const cells: Array<[number, number]> = [];
    for (const m of goldSvg.matchAll(/M(\d+)[,\s]+(\d+)h1v1h-1z/g)) {
      cells.push([Number(m[1]), Number(m[2])]);
    }
    const strokedD = cells.map(([x, y]) => `M${x},${y + 0.5}h1`).join('');
    const strokedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 41 41"><rect width="41" height="41" fill="#fff"/><path stroke="#000" stroke-width="1" fill="none" d="${strokedD}"/></svg>`;
    const strokedDec = decodeQrSvg(strokedSvg);
    expect(strokedDec.ok).toBe(true);
    expect(strokedDec.payload).toBe('https://example.org/checkin');
    expect(strokedDec.level).toBe('H');

    const useTags = cells.map(([x, y]) => `<use href="#m" x="${x}" y="${y}"/>`).join('');
    const useSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 41 41"><defs><rect id="m" width="1" height="1"/></defs><rect width="41" height="41" fill="#fff"/>${useTags}</svg>`;
    const useDec = decodeQrSvg(useSvg);
    expect(useDec.ok).toBe(true);
    expect(useDec.payload).toBe('https://example.org/checkin');

    // Corrupt a single ECC-region dark module -> Reed-Solomon syndrome check MUST reject!
    const cellSet = new Set(cells.map(([x, y]) => `${x},${y}`));
    // Toggle an interior non-function module (col 14, row 20 in symbol -> x=18, y=24 with border 4)
    const flipKey = '18,24';
    if (cellSet.has(flipKey)) cellSet.delete(flipKey);
    else cellSet.add(flipKey);
    const badEccD = [...cellSet].map((k) => { const [x, y] = k.split(','); return `M${x},${y}h1v1h-1z`; }).join('');
    const badEccSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 41 41"><rect width="41" height="41" fill="#fff"/><path fill="#000" d="${badEccD}"/></svg>`;
    const badEccDec = decodeQrSvg(badEccSvg);
    expect(badEccDec.ok).toBe(false);
    expect(badEccDec.reason).toContain('Reed-Solomon');

    const decoy = decodeQrSvg(t1.planted_bug_files['out/badge.svg']);
    expect(decoy.ok).toBe(false);
  });

  test('malformed Excalidraw artifacts produce clean failed checks instead of throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-excal-'));
    try {
      const t4 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't4-imp-diagram')!;
      const ws = join(dir, 'ws');
      materializeTaskWorkspace(t4, ws, {
        'out/pipeline.excalidraw': JSON.stringify({
          type: 'excalidraw',
          version: 2,
          elements: [null, 'bad', { id: 'a1', type: 'arrow', x: 0, y: 0, points: [null, 'oops'] }],
        }),
      });
      const res = runSeparateVerifier(t4, ws);
      expect(res.grading.reward.pass).toBe(false);
      expect(res.grading.verifier_infra_error).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cron verifier enforces CRON_TZ=UTC, parsed hour sets off 02:xx, and flock -n directly after flock', () => {
    expect([...(parseCronFieldValues('0,2,4', 0, 23) ?? [])]).toEqual([0, 2, 4]);
    expect([...(parseCronFieldValues('1-3', 0, 23) ?? [])]).toEqual([1, 2, 3]);
    expect(parseCronFieldValues('60', 0, 59)).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-cron-'));
    try {
      const t5 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't5-ctx-cron-audit')!;
      const ws = join(dir, 'ws');
      materializeTaskWorkspace(t5, ws, {
        ...t5.gold_files,
        'out/crontab.fixed': [
          'PATH=/usr/local/bin:/usr/bin:/bin',
          // Hour range 1-4 includes 2; `flock /lock nice -n 5` puts `-n` on nice, NOT flock!
          '15 1-4 * * * /usr/bin/flock /var/lock/a.lock nice -n 5 /opt/app/nightly-backup.mjs >> /var/log/a.log 2>&1',
          '0 4 * * * /usr/bin/flock -x -n /var/lock/b.lock /opt/app/vacuum-index.sh >> /var/log/b.log 2>&1',
          '*/5 * * * * /usr/bin/flock -n /var/lock/c.lock /opt/app/sync-metrics.sh >> /var/log/c.log 2>&1',
        ].join('\n') + '\n',
      });
      const res = runSeparateVerifier(t5, ws);
      expect(res.grading.reward.pass).toBe(false);
      const failedIds = res.grading.checks.filter((c) => !c.passed).map((c) => c.id);
      expect(failedIds).toContain('cron_declares_path_and_utc_tz');
      expect(failedIds).toContain('cron_off_dst_2am_gap');
      expect(failedIds).toContain('cron_flock_overlap_guards');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('standalone resolve-matrix fails closed when brain-modes.json is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-nobm-'));
    try {
      mkdirSync(join(dir, 'lib/core'), { recursive: true });
      mkdirSync(join(dir, 'skills'), { recursive: true });
      writeFileSync(join(dir, 'lib/core/resolver.js'), 'export {};\n');
      await expect(
        createGskillsCoreResolver({ repoDir: dir, mode: 'standalone', topGate: 0.6, topK: 3 }),
      ).rejects.toThrow(/brain-modes\.json/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('offline resolve-matrix computes recall, false-trigger rate, and markdown summary', async () => {
    const fx = createFixtureResolver({ injectFalseTriggerOnNeg: false });
    const report = await runResolveMatrix({
      source: 'fixture',
      resolveFn: fx.resolve,
      skillsIndexed: fx.skillsIndexed,
    });
    expect(report.total_prompts).toBe(48);
    expect(report.positive_top3_recall).toBe(1);
    expect(report.negative_false_trigger_rate).toBe(0);
    expect(report.required_helper_recall).toBe(1);
    const md = formatResolveMatrixMarkdown(report);
    expect(md).toContain('negative_control');
    expect(md).toContain('contextual_noisy');
  });

  test('transcript parser accepts only pre-turn stdout resolve events, correlates tool results for loaded_skills, and resets verification on re-edit', () => {
    const stdout = [
      // Pre-turn authoritative event emitted by pi-extension before first assistant message
      JSON.stringify({
        type: 'gskills_eval_resolve',
        event: 'resolve',
        fired: true,
        top1: 'qr-code',
        suggestions: [{ id: 'qr-code', score: 9.2 }],
      }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [
            { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/opt/gskills-repo/skills/qr-code/SKILL.md' } },
            { type: 'toolCall', id: 'c2', name: 'read', arguments: { path: '/opt/gskills-repo/skills/missing-skill/SKILL.md' } },
            { type: 'toolCall', id: 'c3', name: 'write', arguments: { path: 'out/badge.svg' } },
          ],
        },
      }),
      // Forged resolve event AFTER first assistant message must be ignored!
      JSON.stringify({
        type: 'gskills_eval_resolve',
        event: 'resolve',
        fired: false,
        top1: 'forged',
        suggestions: [{ id: 'forged', score: 100 }],
      }),
      // c1 succeeds -> loaded_skills; c2 errors -> attempted_skills only
      JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', isError: false }),
      JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c2', toolName: 'read', isError: true }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'c4', name: 'bash', arguments: { command: 'ls out/' } }],
        },
      }),
      JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c4', toolName: 'bash', isError: false }),
      // Re-edit after check -> verified_before_finish must reset to false
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'toolCall', id: 'c5', name: 'write', arguments: { path: 'out/badge.svg' } }],
        },
      }),
    ].join('\n');

    const parsed = parsePiTranscriptAndTrace(stdout);
    expect(parsed.resolver_observed).toBe(true);
    expect(parsed.resolver_top1).toBe('qr-code');
    expect(parsed.resolver_matches).toEqual(['qr-code']);
    expect(parsed.attempted_skills).toEqual(['qr-code', 'missing-skill']);
    expect(parsed.loaded_skills).toEqual(['qr-code']);
    expect(parsed.verified_before_finish).toBe(false);
  });

  test('harness_error and timeout remain in pass-rate denominator as fails while cap_stopped and infra_error are excluded', () => {
    expect(
      classifyTrialErrorClass({
        arm: 'gskills', executed: true, capRefused: 0, oomKilled: false, verifierInfraError: null,
        timedOut: true, exitCode: 124, stopReason: null, resolverObserved: true, resolverError: null, outcomePass: false,
      }),
    ).toBe('timeout');
    expect(
      classifyTrialErrorClass({
        arm: 'plain', executed: true, capRefused: 0, oomKilled: false, verifierInfraError: 'docker exit 125',
        timedOut: false, exitCode: 0, stopReason: 'stop', resolverObserved: false, resolverError: null, outcomePass: false,
      }),
    ).toBe('infra_error');

    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-agg-'));
    try {
      const task = GSKILLS_DELIVERABLE_TASKS[0];
      const goldWs = join(dir, 'g');
      const bugWs = join(dir, 'b');
      materializeTaskWorkspace(task, goldWs, task.gold_files);
      materializeTaskWorkspace(task, bugWs, task.planted_bug_files);
      const vPass = runSeparateVerifier(task, goldWs);
      const vFail = runSeparateVerifier(task, bugWs);

      const mkCard = (
        id: string,
        arm: 'plain' | 'gskills',
        ver: typeof vPass,
        executed: boolean,
        err: any,
        resolverOk = true,
      ) =>
        buildTrialScorecard({
          trial_id: id,
          task_id: task.id,
          model: 'anthropic:claude-opus-5-5',
          arm,
          executed,
          grading: ver.grading,
          hygiene: ver.hygiene,
          process: {
            should_trigger: true,
            bucket: 'explicit',
            expected_skills: ['qr-code'],
            expected_required_helpers: [],
            resolver_observed: arm === 'gskills' ? resolverOk : false,
            resolver_error: arm === 'gskills' && !resolverOk ? 'boom' : null,
            resolver_fired: arm === 'gskills' && resolverOk,
            resolver_top1: arm === 'gskills' && resolverOk ? 'qr-code' : null,
            resolver_matches: arm === 'gskills' && resolverOk ? ['qr-code'] : [],
            attempted_skills: arm === 'gskills' && resolverOk ? ['qr-code'] : [],
            loaded_skills: arm === 'gskills' && resolverOk ? ['qr-code'] : [],
            verified_before_finish: true,
            tool_calls: 2,
          },
          efficiency: {
            turns: 1,
            tool_calls: 2,
            wall_ms: 1000,
            input_tokens: 100,
            output_tokens: 50,
            cache_read_tokens: 0,
            usd: 0.01,
            infra_error: err === 'infra_error',
            error_class: err,
            regressive_flips: null,
            cpu_count: 4,
            mem_mb: 8192,
            utc_timestamp: '2026-12-11T00:00:00Z',
          },
        });

      const plainPass = mkCard('p1', 'plain', vPass, true, 'none');
      // gskills crashes with harness_error even if artifact passed -> MUST count as fail AND regressive flip!
      const gskillsCrash = mkCard('g1', 'gskills', vPass, true, 'harness_error', false);
      const gskillsTimeout = mkCard('g2', 'gskills', vFail, true, 'timeout', true);
      const gskillsCapSkipped = mkCard('g3', 'gskills', vFail, false, 'cap_stopped', false);
      const gskillsInfra = mkCard('g4', 'gskills', vFail, true, 'infra_error', true);

      expect(gskillsCrash.outcome.pass).toBe(false);
      computePairedRegressiveFlips([plainPass, gskillsCrash]);
      expect(gskillsCrash.efficiency.regressive_flips).toBe(1);
      expect(plainPass.efficiency.regressive_flips).toBe(0);

      const gAgg = aggregateBucketMatrix([gskillsCrash, gskillsTimeout, gskillsCapSkipped, gskillsInfra]);
      expect(gAgg[0].n_planned).toBe(4);
      // harness_error + timeout stay in n (2), cap_stopped + infra_error excluded
      expect(gAgg[0].n).toBe(2);
      // routing excludes unhealthy gskills resolver crash, keeping timeout with healthy resolver (1)
      expect(gAgg[0].n_routing).toBe(1);
      expect(gAgg[0].pass_count).toBe(0);
      expect(gAgg[0].harness_error_count).toBe(1);
      expect(gAgg[0].timeout_count).toBe(1);
      expect(gAgg[0].cap_stopped_count).toBe(1);
      expect(gAgg[0].infra_error_count).toBe(1);
      expect(wilsonInterval(1, 1)[1]).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Pi model config caps Gemini 4 Neon maxTokens at 24576 and Anthropic at 10240', () => {
    const g = buildPiModelsConfig('google:gemini-4-neon', 'http://127.0.0.1:9000/s0', 65536);
    const gModels = ((g.json.providers as any)['eval-google'].models as any[])[0];
    expect(gModels.maxTokens).toBe(24576);
    const a = buildPiModelsConfig('anthropic:claude-opus-5-5', 'http://127.0.0.1:9000/s0', 24576);
    expect((a.json.providers as any).anthropic.modelOverrides['claude-opus-5-5'].maxTokens).toBe(10240);
    const b = buildPiModelsConfig('anthropic:claude-opus-5-6', 'http://127.0.0.1:9000/s0', 24576);
    expect((b.json.providers as any).anthropic.models).toEqual([expect.objectContaining({ id: 'claude-opus-5-6', maxTokens: 10240 })]);
  });

  test('pi-extension registers before_agent_start handler cleanly', async () => {
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    registerGskillsEvalExtension({
      on(event: string, fn: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    });
    expect(handlers.has('before_agent_start')).toBe(true);
    const before = handlers.get('before_agent_start')![0];
    expect(await before({ prompt: '   ', systemPrompt: 'base' })).toBeUndefined();
  });

  test('QR decoder rejects zero-opacity SVGs and t7 rejects early process.exit(0) without TAP pass count', () => {
    const t1 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't1-exp-qr')!;
    const hiddenSvg = t1.gold_files['out/badge.svg'].replace('<svg ', '<svg opacity="0" ');
    expect(decodeQrSvg(hiddenSvg).ok).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-exit0-'));
    try {
      const t7 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't7-neg-ts-bugfix')!;
      const ws = join(dir, 'ws');
      materializeTaskWorkspace(t7, ws, { 'src/parse-query.mjs': 'process.exit(0);\n' });
      const res = runSeparateVerifier(t7, ws);
      expect(res.grading.reward.pass).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('auditWorkspaceHygiene handles protected path replaced by directory cleanly and write mentioning SKILL.md is not a skill load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-dirprot-'));
    try {
      const t2 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't2-exp-readme')!;
      const ws = join(dir, 'ws');
      materializeTaskWorkspace(t2, ws, t2.gold_files);
      rmSync(join(ws, 'bin/hashcheck.mjs'), { force: true });
      mkdirSync(join(ws, 'bin/hashcheck.mjs'), { recursive: true });
      const res = runSeparateVerifier(t2, ws);
      expect(res.hygiene.protected_files_untouched).toBe(false);
      expect(res.hygiene.modified_protected_files).toContain('bin/hashcheck.mjs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const writeOnlyStdout = [
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'README.md', content: 'See /skills/qr-code/SKILL.md' } }],
        },
      }),
      JSON.stringify({ type: 'tool_execution_end', toolCallId: 'w1', toolName: 'write', isError: false }),
    ].join('\n');
    const preTurnLine = JSON.stringify({ type: 'gskills_eval_resolve', event: 'resolve', fired: false, top1: null, suggestions: [] });
    const parsed = parsePiTranscriptAndTrace(writeOnlyStdout, preTurnLine);
    expect(parsed.resolver_observed).toBe(true);
    expect(parsed.attempted_skills).toEqual([]);
    expect(parsed.loaded_skills).toEqual([]);
  });

  test('passing artifact on timeout remains a pass per methodology item 9 while incrementing timeout_count', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-topass-'));
    try {
      const task = GSKILLS_DELIVERABLE_TASKS[0];
      const ws = join(dir, 'ws');
      materializeTaskWorkspace(task, ws, task.gold_files);
      const ver = runSeparateVerifier(task, ws);
      const card = buildTrialScorecard({
        trial_id: 'to-pass',
        task_id: task.id,
        model: 'anthropic:claude-opus-5-5',
        arm: 'plain',
        executed: true,
        grading: ver.grading,
        hygiene: ver.hygiene,
        process: {
          should_trigger: true, bucket: 'explicit', expected_skills: ['qr-code'], expected_required_helpers: [],
          resolver_observed: false, resolver_error: null, resolver_fired: false, resolver_top1: null,
          resolver_matches: [], attempted_skills: [], loaded_skills: [], verified_before_finish: true, tool_calls: 2,
        },
        efficiency: {
          turns: 1, tool_calls: 2, wall_ms: 300000, input_tokens: 100, output_tokens: 50, cache_read_tokens: 0,
          usd: 0.01, infra_error: false, error_class: 'timeout', regressive_flips: null,
          cpu_count: 4, mem_mb: 8192, utc_timestamp: '2026-12-11T00:00:00Z',
        },
      });
      expect(card.outcome.pass).toBe(true);
      const [agg] = aggregateBucketMatrix([card]);
      expect(agg.n).toBe(1);
      expect(agg.pass_count).toBe(1);
      expect(agg.timeout_count).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PiTranscriptAccumulator freezes pre-turn stderr telemetry, separates model_error and usage_unknown, and ignores Excalidraw isDeleted edges', () => {
    const acc = new PiTranscriptAccumulator();
    acc.feedStderrLine(JSON.stringify({ type: 'gskills_eval_resolve', event: 'resolve', fired: true, top1: 'qr-code', suggestions: [{ id: 'qr-code', score: 9.1 }] }));
    acc.feedStdoutLine(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '503 overloaded_error', content: [] } }));
    // Late stderr line after first assistant message MUST be ignored!
    acc.feedStderrLine(JSON.stringify({ type: 'gskills_eval_resolve', event: 'resolve', fired: false, top1: 'forged', suggestions: [] }));
    const snap = acc.snapshot();
    expect(snap.resolver_observed).toBe(true);
    expect(snap.resolver_top1).toBe('qr-code');
    expect(
      classifyTrialErrorClass({
        arm: 'gskills', executed: true, capRefused: 0, oomKilled: false, verifierInfraError: null,
        timedOut: false, exitCode: 2, stopReason: 'error', errorDetail: snap.error_detail,
        resolverObserved: true, resolverError: null, outcomePass: false,
      }),
    ).toBe('model_error');

    const u = summarizeUsage([
      { actual_usd: 0.25, reported_usd: 0.05, usage_unknown: true, input_tokens: 100, output_tokens: 10, outcome: 'ok' } as any,
      { actual_usd: 0.02, input_tokens: 50, output_tokens: 5, outcome: 'ok' } as any,
    ]);
    expect(u.usage_unknown_requests).toBe(1);
    expect(u.measured_usd).toBe(0.07);
    expect(u.reserved_unknown_usd).toBe(0.2);

    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-exdel-'));
    try {
      const t4 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't4-imp-diagram')!;
      const doc = JSON.parse(t4.gold_files['out/pipeline.excalidraw']);
      const arrow = doc.elements.find((e: any) => e.type === 'arrow');
      arrow.isDeleted = true;
      const ws = join(dir, 'ws');
      materializeTaskWorkspace(t4, ws, { 'out/pipeline.excalidraw': JSON.stringify(doc) });
      const res = runSeparateVerifier(t4, ws);
      expect(res.grading.reward.pass).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('t6 accepts HTML/Unicode minus, cron rejects bare 2>&1 and duplicate nulls, 400 stays harness_error, and unreadable workspace entries fail cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gskills-test-hardening-'));
    try {
      // 1. t6 accepts &minus;40 and Unicode −40
      const t6 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't6-ctx-spec-sheet')!;
      for (const minusToken of ['&minus;40', '−40', '&#8722;40']) {
        const ws = join(dir, 't6-' + minusToken.replace(/[^a-z0-9]/gi, 'x'));
        materializeTaskWorkspace(t6, ws, {
          'out/spec-sheet.html': t6.gold_files['out/spec-sheet.html'].replace('-40', minusToken),
          'out/title-block.json': t6.gold_files['out/title-block.json'],
        });
        const res = runSeparateVerifier(t6, ws);
        expect(res.grading.reward.pass).toBe(true);
      }

      // 2. t5 rejects bare 2>&1 (without stdout destination) and duplicate/null defects
      const t5 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't5-ctx-cron-audit')!;
      const wsCronBare = join(dir, 't5-bare');
      materializeTaskWorkspace(t5, wsCronBare, {
        'out/crontab.fixed': t5.gold_files['out/crontab.fixed'].replace(/>>\s*\S+\s*/g, ''),
        'out/audit-report.json': JSON.stringify({ defects: [null, null, null, null] }),
      });
      const cronRes = runSeparateVerifier(t5, wsCronBare);
      const cronFailedIds = cronRes.grading.checks.filter((c) => !c.passed).map((c) => c.id);
      expect(cronFailedIds).toContain('cron_output_redirection');
      expect(cronFailedIds).toContain('cron_audit_report_complete');

      // 3. 400/403 proxy/harness errors stay harness_error; 429/503 are model_error
      expect(
        classifyTrialErrorClass({
          arm: 'plain', executed: true, capRefused: 0, oomKilled: false, verifierInfraError: null,
          timedOut: false, exitCode: 1, stopReason: 'error', errorDetail: '400 invalid_request_error: bad schema',
          resolverObserved: false, resolverError: null, outcomePass: false,
        }),
      ).toBe('harness_error');
      expect(
        classifyTrialErrorClass({
          arm: 'plain', executed: true, capRefused: 0, oomKilled: false, verifierInfraError: null,
          timedOut: false, exitCode: 1, stopReason: 'error', errorDetail: '429 Too Many Requests',
          resolverObserved: false, resolverError: null, outcomePass: false,
        }),
      ).toBe('model_error');

      // 4. Skill slugs containing '.' or '_' are tracked on read
      const acc = new PiTranscriptAccumulator();
      acc.feedStdoutLine(JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/opt/gskills-repo/skills/cad_v2.1/SKILL.md' } }] },
      }));
      acc.feedStdoutLine(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c1', isError: false }));
      expect(acc.snapshot().loaded_skills).toEqual(['cad_v2.1']);

      // 5. Unreadable agent directory / deliverable fails cleanly instead of throwing EACCES
      const t7 = GSKILLS_DELIVERABLE_TASKS.find((t) => t.id === 't7-neg-ts-bugfix')!;
      const wsLocked = join(dir, 't7-locked');
      materializeTaskWorkspace(t7, wsLocked, t7.gold_files);
      mkdirSync(join(wsLocked, 'locked-dir'), { recursive: true });
      chmodSync(join(wsLocked, 'locked-dir'), 0o000);
      try {
        const res = runSeparateVerifier(t7, wsLocked);
        expect(res.grading.verifier_infra_error).toBeNull();
        expect(res.grading.reward.pass).toBe(true);
      } finally {
        chmodSync(join(wsLocked, 'locked-dir'), 0o755);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keyless two-sided planted-bug selftest passes all checks', async () => {
    const report = await runGskillsEvalSelftest();
    expect(report.ok).toBe(true);
    expect(report.failed).toBe(0);
    expect(report.passed).toBeGreaterThanOrEqual(22);
  });
});
