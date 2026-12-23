/**
 * Unit & integration tests for the composable Ideal Harness stack on Pi 1.5.0 (scripts/ideal-harness/).
 * Keyless ($0 API): proves zero toggle cross-contamination across all 16 flag combinations,
 * per-session folding security, offline gskills resolver behavior, memory-notes tracking,
 * git-free lean_review diffing, Stage-0 task graders, and interaction aggregation math.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aggregateExposureEvents, ExposureRecorder, readExposureLog } from '../scripts/ideal-harness/exposure.ts';
import { mountIdealHarness, resolveRuntimeConfig } from '../scripts/ideal-harness/extension.ts';
import {
  createSessionFoldStore,
  FoldingController,
  formatFoldDigest,
  type AgentMessageLike,
} from '../scripts/ideal-harness/layers/folding.ts';
import { formatResolvedSkillHint, resolveOfflineGskills } from '../scripts/ideal-harness/layers/gskills.ts';
import { captureWorkspaceSnapshot, computeWorkspaceDiff } from '../scripts/ideal-harness/layers/lean-review.ts';
import {
  buildMemoryNotesPromptBlock,
  extractMemoryPathsFromBash,
  normalizeMemoryNotePath,
  splitShellSegments,
  tokenizeShellSegment,
} from '../scripts/ideal-harness/layers/memory-notes.ts';
import {
  buildProviderStopGateRequest,
  buildStopGateUserPrompt,
  createDefaultHttpStopGateEvaluator,
  parseProviderStopGateResponse,
  postJsonWithDeadline,
  resolveStopGateTarget,
} from '../scripts/ideal-harness/layers/stop-gate.ts';
import {
  aggregateArmTrials,
  buildContainerRuntimeMounts,
  buildFullGraderDockerArgs,
  buildPiModelsJson,
  classifyTrialStatus,
  computeInteractionDiagnostic,
  DEFAULT_FOLDING_BUDGET_TOKENS,
  parseCli,
  resolveProviderKeyEnv,
  runStage0Ablation,
  wilsonInterval,
  type Stage0TrialRecord,
} from '../scripts/ideal-harness/runner.ts';
import { FakePiHost, runIdealHarnessSelftest } from '../scripts/ideal-harness/selftest.ts';
import { buildGraderDockerArgs, STAGE0_TASKS } from '../scripts/ideal-harness/tasks.ts';
import {
  ARM_PRESETS,
  createDefaultConfig,
  DEFAULT_MEMORY_NOTES_CONFIG,
  DEFAULT_STOP_GATE_CONFIG,
  expectedToolsForFlags,
  flagsToArmLabel,
  flagsToCliArgs,
  parseFlagsFromArgv,
  parseStopGateCliFromArgv,
  type IdealHarnessFlags,
} from '../scripts/ideal-harness/types.ts';

describe('ideal-harness toggle parsing & presets', () => {
  test('parses independent flags and stops strictly at -- boundary', () => {
    const f = parseFlagsFromArgv(['--folding', '--lean-review', '--stop-gate', '--', '--gskills', '--memory-notes']);
    expect(f).toEqual({ folding: true, gskills: false, memoryNotes: false, leanReview: true, stopGate: true });
    expect(flagsToCliArgs(f)).toEqual(['--folding', '--lean-review', '--stop-gate']);
    expect(flagsToArmLabel(f)).toBe('+F+R+G');
  });

  test('CLI --no-* flags override HE_IDEAL_HARNESS_CONFIG env flags and stop-gate CLI options win', () => {
    const cfg = resolveRuntimeConfig(
      ['--no-folding', '--no-lean-review', '--stop-gate', '--stop-gate-model', 'anthropic:claude-opus-5-5', '--stop-gate-effort', 'high', '--', '--folding'],
      {
        HE_IDEAL_HARNESS_CONFIG: JSON.stringify({
          sessionId: 'cli-override',
          flags: { folding: true, gskills: true, memoryNotes: false, leanReview: true, stopGate: false },
          stopGate: { model: 'google:gemini-4-neon', effort: 'low', maxReminds: 1 },
        }),
      },
    );
    expect(cfg.flags).toEqual({ folding: false, gskills: true, memoryNotes: false, leanReview: false, stopGate: true });
    expect(cfg.stopGate.model).toBe('anthropic:claude-opus-5-5');
    expect(cfg.stopGate.effort).toBe('high');
    expect(cfg.stopGate.maxReminds).toBe(1);
    expect(parseStopGateCliFromArgv(['--stop-gate-effort=medium', '--', '--stop-gate-effort=low'])).toEqual({ effort: 'medium' });
  });

  test('arm presets map to exact labels and tool sets', () => {
    expect(flagsToArmLabel(ARM_PRESETS.plain)).toBe('plain');
    expect(expectedToolsForFlags(ARM_PRESETS.plain)).toEqual([]);
    expect(flagsToArmLabel(ARM_PRESETS.folding)).toBe('+F');
    expect(expectedToolsForFlags(ARM_PRESETS.folding)).toEqual(['context_compact', 'unfold']);
    expect(flagsToArmLabel(ARM_PRESETS['memory-review'])).toBe('+M+R');
    expect(expectedToolsForFlags(ARM_PRESETS['memory-review'])).toEqual(['lean_review']);
    expect(flagsToArmLabel(ARM_PRESETS['full-stack'])).toBe('+F+S+M+R');
    expect(expectedToolsForFlags(ARM_PRESETS['full-stack'])).toEqual(['context_compact', 'lean_review', 'resolve_skill', 'unfold']);
  });

  test('HE_IDEAL_HARNESS_CONFIG merges cleanly with CLI flags', () => {
    const cfg = resolveRuntimeConfig(['--folding'], {
      HE_IDEAL_HARNESS_CONFIG: JSON.stringify({
        sessionId: 'env-sess',
        flags: { leanReview: true },
        folding: { budgetTokens: 12000 },
      }),
    });
    expect(cfg.sessionId).toBe('env-sess');
    expect(cfg.flags).toEqual({ folding: true, gskills: false, memoryNotes: false, leanReview: true, stopGate: false });
    expect(cfg.folding.budgetTokens).toBe(12000);
  });
});

describe('ideal-harness folding layer', () => {
  test('folds old large outputs while keeping recent steps whole, supports unfold and 85% cue + context_compact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-fold-test-'));
    try {
      const rec = new ExposureRecorder('sess-1', ARM_PRESETS.folding);
      const ctrl = new FoldingController(
        'sess-1',
        {
          budgetTokens: 1000,
          triggerRatio: 0.5,
          compactionOnly: true,
          targetRatio: 0.3,
          keepSteps: 1,
          minChars: 200,
          unfoldCap: 500,
          cueAt: 0.85,
          overheadTokens: 150,
          minSavingsTokens: 200,
          minHysteresisTokens: 200,
          baseDir: dir,
        },
        rec,
      );

      const secretLine = 'BURIED_LINE_8: idempotency_header=X-Billing-Idempotency-Key';
      const hugeBody = ['first line header', ...Array(6).fill('pad'), secretLine, ...Array(80).fill('noise payload 1234567890')].join('\n');
      const messages: AgentMessageLike[] = [
        { role: 'user', content: 'Fix billing' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1' }] },
        { role: 'toolResult', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: hugeBody }] },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tc2' }] },
        { role: 'toolResult', toolCallId: 'tc2', toolName: 'read', content: [{ type: 'text', text: 'recent tool output kept whole' }] },
      ];

      const folded = ctrl.transformContext(messages);
      const tc1Text = (folded[2].content as Array<{ text?: string }>)[0]?.text ?? '';
      const tc2Text = (folded[4].content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(tc1Text).toContain('[folded f1-');
      expect(tc1Text).not.toContain('BURIED_LINE_8');
      expect(tc2Text).toBe('recent tool output kept whole');

      const match = tc1Text.match(/\[folded (f\d+-[0-9a-f]{8}):/);
      expect(match).not.toBeNull();
      const unfolded = ctrl.unfold(match![1]);
      expect(unfolded.found).toBe(true);
      expect(unfolded.text).toContain('BURIED_LINE_8');
      expect(unfolded.text).toContain('[unfold cut this output at 500 chars');

      // Cross-session unfold refusal on underlying store
      const cross = ctrl.store.unfold('other-session', match![1]);
      expect(cross.found).toBe(false);

      // Push utilization past 85% via large recent step (kept whole, so cue fires)
      const highMessages: AgentMessageLike[] = [
        ...messages,
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tc3' }] },
        { role: 'toolResult', toolCallId: 'tc3', toolName: 'bash', content: [{ type: 'text', text: 'Z'.repeat(3200) }] },
      ];
      ctrl.transformContext(highMessages);
      expect(ctrl.isCueing).toBe(true);
      const cued = ctrl.maybeAppendBudgetCue('bash', [{ type: 'text', text: 'ok' }]);
      expect(cued).not.toBeNull();
      expect(cued![1].text).toContain('context_compact');

      // Stage and apply context_compact
      ctrl.stageCompact('tc-comp', 'Keep X-Billing-Idempotency-Key and state/processed.json', 1);
      const compacted = ctrl.transformContext([
        ...highMessages,
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-comp' }] },
        { role: 'toolResult', toolCallId: 'tc-comp', toolName: 'context_compact', content: [{ type: 'text', text: 'staged' }] },
      ]);
      expect(JSON.stringify(compacted)).toContain('[context_compact: your summary of the cleared tool outputs]');

      const summary = rec.summarize();
      expect(summary.folding_triggered).toBe(true);
      expect(summary.unfold_called).toBe(true);
      expect(summary.budget_warning_triggered).toBe(true);
      expect(summary.context_compact_called).toBe(true);

      ctrl.cleanup();
      expect(existsSync(ctrl.store.dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('formatFoldDigest matches deterministic single-digest contract', () => {
    const d = formatFoldDigest('f1-deadbeef', 'bash', true, 'line one\nmiddle\nline last');
    expect(d).toContain('[folded f1-deadbeef: output of bash (error)');
    expect(d).toContain('Call unfold with id "f1-deadbeef"');
  });

  test('compaction-only folding keeps prefix byte-identical between compaction boundaries and fires on threshold or session_before_compact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-compaction-only-'));
    try {
      const rec = new ExposureRecorder('sess-comp', ARM_PRESETS.folding);
      const ctrl = new FoldingController(
        'sess-comp',
        {
          budgetTokens: 10_000,
          triggerRatio: 0.60,
          compactionOnly: true,
          targetRatio: 0.35,
          keepSteps: 1,
          minChars: 200,
          unfoldCap: 500,
          cueAt: 0.85,
          overheadTokens: 500,
          baseDir: dir,
        },
        rec,
      );

      const t1: AgentMessageLike[] = [
        { role: 'user', content: 'Audit log' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'm1' }] },
        { role: 'toolResult', toolCallId: 'm1', toolName: 'read', content: [{ type: 'text', text: 'A'.repeat(4000) }] },
      ];
      const o1 = ctrl.transformContext(t1);
      const t2: AgentMessageLike[] = [
        ...t1,
        { role: 'assistant', content: [{ type: 'toolCall', id: 'm2' }] },
        { role: 'toolResult', toolCallId: 'm2', toolName: 'read', content: [{ type: 'text', text: 'B'.repeat(4000) }] },
      ];
      const o2 = ctrl.transformContext(t2);
      const t3: AgentMessageLike[] = [
        ...t2,
        { role: 'assistant', content: [{ type: 'toolCall', id: 'm3' }] },
        { role: 'toolResult', toolCallId: 'm3', toolName: 'read', content: [{ type: 'text', text: 'C'.repeat(4000) }] },
      ];
      const o3 = ctrl.transformContext(t3);

      // Strictly append-only across all turns below 60% compaction threshold (6,000 tokens).
      // Turn 1 establishes the initial prefix; Turns 2 & 3 preserve it byte-identically => 2 preserved turns.
      expect(ctrl.compactionEpoch).toBe(0);
      expect(ctrl.prefixPreservedTurns).toBe(2);
      // Diagnostic count tracks consecutive preserved turns without inflating layer_activations.folding or folding_triggered.
      const preCompactSummary = rec.summarize();
      expect(preCompactSummary.counts.folding_prefix_preserved_turns).toBe(2);
      expect(preCompactSummary.folding_triggered).toBe(false);
      expect(preCompactSummary.layer_activations.folding).toBe(0);
      expect(JSON.stringify(o2.slice(0, o1.length))).toBe(JSON.stringify(o1));
      expect(JSON.stringify(o3.slice(0, o2.length))).toBe(JSON.stringify(o2));
      expect(JSON.stringify(o3)).not.toContain('[folded ');

      // Crossing 60% threshold triggers ONE atomic compaction pass.
      const t4: AgentMessageLike[] = [
        ...t3,
        { role: 'assistant', content: [{ type: 'toolCall', id: 'm4' }] },
        { role: 'toolResult', toolCallId: 'm4', toolName: 'read', content: [{ type: 'text', text: 'D'.repeat(16_000) }] },
      ];
      const o4 = ctrl.transformContext(t4);
      expect(ctrl.compactionEpoch).toBe(1);
      expect(JSON.stringify(o4)).toContain('[folded f1-');

      // Follow-up turn below next hysteresis threshold keeps the post-compaction prefix byte-identical.
      const t5: AgentMessageLike[] = [
        ...t4,
        { role: 'assistant', content: [{ type: 'toolCall', id: 'm5' }] },
        { role: 'toolResult', toolCallId: 'm5', toolName: 'read', content: [{ type: 'text', text: 'E'.repeat(1000) }] },
      ];
      const o5 = ctrl.transformContext(t5);
      expect(ctrl.compactionEpoch).toBe(1);
      expect(JSON.stringify(o5.slice(0, o4.length))).toBe(JSON.stringify(o4));

      // Explicit host compaction boundary (session_before_compact) triggers epoch 2 cleanly.
      ctrl.markCompactionBoundary();
      const o6 = ctrl.transformContext(t5);
      expect(ctrl.compactionEpoch).toBe(2);
      expect(JSON.stringify(o6)).toContain('[folded f');
      ctrl.cleanup();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('automatic threshold compaction rejects micro-compactions below min-savings floor and advances hysteresis without spilling', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-min-savings-'));
    try {
      const rec = new ExposureRecorder('sess-micro', ARM_PRESETS.folding);
      // Reproduces Probe A: budget=7,500 (threshold=4,500), context crosses threshold (~5,300 msg tokens),
      // but older foldable tool outputs only save ~300 tokens (< max(2000, 25% of msgTokensBefore)).
      const ctrl = new FoldingController(
        'sess-micro',
        {
          budgetTokens: 7_500,
          triggerRatio: 0.60,
          compactionOnly: true,
          targetRatio: 0.40,
          keepSteps: 1,
          minChars: 600,
          unfoldCap: 12_000,
          cueAt: 0.85,
          overheadTokens: 1_800,
          baseDir: dir,
        },
        rec,
      );

      const t1: AgentMessageLike[] = [
        { role: 'user', content: 'P'.repeat(4_000) },
        { role: 'assistant', content: [{ type: 'toolCall', id: 's1' }] },
        { role: 'toolResult', toolCallId: 's1', toolName: 'read', content: [{ type: 'text', text: 'S'.repeat(1_400) }] },
        { role: 'assistant', content: [{ type: 'toolCall', id: 's2' }] },
        { role: 'toolResult', toolCallId: 's2', toolName: 'read', content: [{ type: 'text', text: 'R'.repeat(14_000) }] },
      ];
      const o1 = ctrl.transformContext(t1);
      expect(ctrl.compactionEpoch).toBe(0);
      expect(JSON.stringify(o1)).not.toContain('[folded ');
      expect(rec.summarize().folding_triggered).toBe(false);
      // Hysteresis must jump past totalBefore by >= 4,000 tokens (default minHysteresisTokens) so follow-up turns stay append-only.
      expect(ctrl.compactionThresholdTokens).toBeGreaterThanOrEqual(ctrl.usedTokens + 4_000);

      // Follow-up turn stays byte-identical prefix-preserved (zero cache-write churn).
      const t2: AgentMessageLike[] = [
        ...t1,
        { role: 'assistant', content: [{ type: 'toolCall', id: 's3' }] },
        { role: 'toolResult', toolCallId: 's3', toolName: 'read', content: [{ type: 'text', text: 'T'.repeat(1_600) }] },
      ];
      const o2 = ctrl.transformContext(t2);
      expect(ctrl.compactionEpoch).toBe(0);
      expect(JSON.stringify(o2.slice(0, o1.length))).toBe(JSON.stringify(o1));
      expect(ctrl.prefixPreservedTurns).toBe(1);

      // Explicit host session_before_compact still folds eligible outputs when host resets prefix.
      ctrl.markCompactionBoundary();
      const o3 = ctrl.transformContext(t2);
      expect(ctrl.compactionEpoch).toBe(1);
      expect(JSON.stringify(o3)).toContain('[folded f1-');

      ctrl.cleanup();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('production 120k folding budget enforces 25% ratio savings floor and compacts when savings meet floor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-prod-120k-'));
    try {
      const rec = new ExposureRecorder('sess-prod', ARM_PRESETS.folding);
      const ctrl = new FoldingController(
        'sess-prod',
        {
          budgetTokens: DEFAULT_FOLDING_BUDGET_TOKENS,
          triggerRatio: 0.60,
          compactionOnly: true,
          targetRatio: 0.40,
          keepSteps: 1,
          minChars: 600,
          unfoldCap: 12_000,
          cueAt: 0.85,
          overheadTokens: 1_800,
          baseDir: dir,
        },
        rec,
      );
      expect(DEFAULT_FOLDING_BUDGET_TOKENS).toBe(120_000);
      expect(parseCli([]).foldingBudgetTokens).toBe(120_000);
      expect(parseCli(['--folding-budget', '7500']).foldingBudgetTokens).toBe(7_500);

      // Cross 72k threshold (~75k msg tokens -> requiredSavings = max(2000, round(75000*0.25)) ~= 18,750),
      // with only 5,000 tokens foldable -> rejected, zero prefix mutation.
      const smallFoldable: AgentMessageLike[] = [
        { role: 'user', content: 'U'.repeat(240_000) },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'p1' }] },
        { role: 'toolResult', toolCallId: 'p1', toolName: 'read', content: [{ type: 'text', text: 'F'.repeat(20_000) }] },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'p2' }] },
        { role: 'toolResult', toolCallId: 'p2', toolName: 'read', content: [{ type: 'text', text: 'K'.repeat(40_000) }] },
      ];
      const outReject = ctrl.transformContext(smallFoldable);
      expect(ctrl.compactionEpoch).toBe(0);
      expect(JSON.stringify(outReject)).not.toContain('[folded ');

      // Realistic pass on a fresh controller where foldable older outputs exceed 25% of msgTokensBefore (~30k saved out of ~75k).
      const recPass = new ExposureRecorder('sess-prod-pass', ARM_PRESETS.folding);
      const ctrlPass = new FoldingController(
        'sess-prod-pass',
        {
          budgetTokens: DEFAULT_FOLDING_BUDGET_TOKENS,
          triggerRatio: 0.60,
          compactionOnly: true,
          targetRatio: 0.40,
          keepSteps: 1,
          minChars: 600,
          unfoldCap: 12_000,
          cueAt: 0.85,
          overheadTokens: 1_800,
          baseDir: dir,
        },
        recPass,
      );
      const realisticFoldable: AgentMessageLike[] = [
        { role: 'user', content: 'Fix regression' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'r1' }] },
        { role: 'toolResult', toolCallId: 'r1', toolName: 'read', content: [{ type: 'text', text: 'A'.repeat(120_000) }] },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'r2' }] },
        { role: 'toolResult', toolCallId: 'r2', toolName: 'read', content: [{ type: 'text', text: 'B'.repeat(120_000) }] },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'r3' }] },
        { role: 'toolResult', toolCallId: 'r3', toolName: 'read', content: [{ type: 'text', text: 'C'.repeat(60_000) }] },
      ];
      const outPass = ctrlPass.transformContext(realisticFoldable);
      expect(ctrlPass.compactionEpoch).toBe(1);
      expect(JSON.stringify(outPass)).toContain('[folded f1-');
      expect(recPass.summarize().folding_triggered).toBe(true);
      expect(recPass.summarize().counts.tokens_saved_estimate).toBeGreaterThanOrEqual(20_000);

      // Estimator alignment: loop early-break must use exact serialized char length matching estimateMessageTokens,
      // so a batch that crosses target + 2,000-token floor only after folding both items folds both instead of stopping at 1,999.
      const recAlign = new ExposureRecorder('sess-align', ARM_PRESETS.folding);
      const ctrlAlign = new FoldingController(
        'sess-align',
        {
          budgetTokens: 4_000,
          triggerRatio: 0.60,
          compactionOnly: true,
          targetRatio: 0.40,
          keepSteps: 1,
          minChars: 600,
          minSavingsTokens: 2_000,
          minSavingsRatio: 0.25,
          unfoldCap: 12_000,
          cueAt: 0.85,
          overheadTokens: 0,
          baseDir: dir,
        },
        recAlign,
      );
      const alignedHistory: AgentMessageLike[] = [
        { role: 'user', content: 'Fix bug' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'a1' }] },
        { role: 'toolResult', toolCallId: 'a1', toolName: 'read', content: [{ type: 'text', text: 'A'.repeat(8_288) }] },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'a2' }] },
        { role: 'toolResult', toolCallId: 'a2', toolName: 'read', content: [{ type: 'text', text: 'B'.repeat(3_300) }] },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'a3' }] },
        { role: 'toolResult', toolCallId: 'a3', toolName: 'read', content: [{ type: 'text', text: 'C'.repeat(4_300) }] },
      ];
      const outAlign = ctrlAlign.transformContext(alignedHistory);
      expect(ctrlAlign.compactionEpoch).toBe(1);
      expect(JSON.stringify(outAlign)).toContain('[folded f1-');
      expect(recAlign.summarize().counts.tokens_saved_estimate).toBeGreaterThanOrEqual(2_000);

      // minSavingsRatio > 1 is clamped to 1.0 instead of requiring impossible >100% savings.
      const recClamp = new ExposureRecorder('sess-clamp', ARM_PRESETS.folding);
      const ctrlClamp = new FoldingController(
        'sess-clamp',
        {
          budgetTokens: 4_000,
          triggerRatio: 0.60,
          compactionOnly: true,
          targetRatio: 0.40,
          keepSteps: 1,
          minChars: 600,
          minSavingsTokens: 0,
          minSavingsRatio: 1.5,
          unfoldCap: 12_000,
          cueAt: 0.85,
          overheadTokens: 0,
          baseDir: dir,
        },
        recClamp,
      );
      const outClamp = ctrlClamp.transformContext(alignedHistory);
      expect(ctrlClamp.compactionEpoch).toBe(0);
      expect(JSON.stringify(outClamp)).not.toContain('[folded ');

      ctrl.cleanup();
      ctrlPass.cleanup();
      ctrlAlign.cleanup();
      ctrlClamp.cleanup();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('estimateMessageTokens prices image blocks at fixed token cost and ignores opaque thinking signatures', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-img-'));
    try {
      const rec = new ExposureRecorder('sess-img', ARM_PRESETS.folding);
      const ctrl = new FoldingController(
        'sess-img',
        {
          budgetTokens: 120_000,
          triggerRatio: 0.60,
          compactionOnly: true,
          targetRatio: 0.40,
          keepSteps: 2,
          minChars: 600,
          minSavingsTokens: 2_000,
          minSavingsRatio: 0.25,
          unfoldCap: 12_000,
          cueAt: 0.85,
          overheadTokens: 2_000,
          baseDir: dir,
        },
        rec,
      );
      const hugeBase64 = 'A'.repeat(3_000_000);
      const history: AgentMessageLike[] = [
        { role: 'user', content: 'Inspect video frame' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Checking frame', thinkingSignature: 'S'.repeat(200_000) },
            { type: 'toolCall', id: 'img1', thoughtSignature: 'T'.repeat(200_000) },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'img1',
          toolName: 'read',
          content: [
            { type: 'text', text: 'Read image file [image/png]' },
            { type: 'image', mimeType: 'image/png', data: hugeBase64 },
            undefined as unknown as { type: string },
          ],
        },
      ];
      ctrl.transformContext(history);
      expect(ctrl.usedTokens).toBeLessThan(5_000);
      expect(ctrl.isCueing).toBe(false);
      expect(ctrl.compactionEpoch).toBe(0);
      ctrl.cleanup();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('createSessionFoldStore enforces cross-session write refusal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-store-'));
    try {
      const store = createSessionFoldStore('owner-1', dir);
      expect(() => store.spill('owner-2', 'payload')).toThrow('Cross-session fold write refused');
      store.cleanup();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ideal-harness gskills, memory-notes, and lean-review layers', () => {
  test('gskills offline fixture catalog resolves matching workflows and stays silent on ordinary coding prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-gskills-'));
    try {
      const skillMd = join(dir, 'skills', 'single-page-html', 'SKILL.md');
      mkdirSync(join(dir, 'skills', 'single-page-html'), { recursive: true });
      writeFileSync(skillMd, '# single-page-html\nInline CSS and forbid network URLs.\n');
      const catalog = join(dir, 'catalog.json');
      writeFileSync(
        catalog,
        JSON.stringify([
          {
            id: 'single-page-html',
            summary: 'Turn markdown into one standalone offline single HTML file with zero network requests.',
            triggers: ['single html file', 'self-contained html', 'offline html file'],
            skill_md: skillMd,
          },
        ]),
      );

      const hit = await resolveOfflineGskills('Turn this into a standalone single html file offline', {
        includeBrain: false,
        topK: 3,
        minScore: 4.5,
        fixtureCatalogPath: catalog,
      });
      expect(hit.ok).toBe(true);
      expect(hit.matched).toBe(true);
      expect(hit.matches[0]?.id).toBe('single-page-html');
      expect(formatResolvedSkillHint(hit.matches)).toContain('single-page-html');

      const miss = await resolveOfflineGskills('Fix off-by-one bug in binary search helper', {
        includeBrain: false,
        topK: 3,
        minScore: 4.5,
        fixtureCatalogPath: catalog,
      });
      expect(miss.ok).toBe(true);
      expect(miss.matched).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('memory-notes path normalization and bash detection', () => {
    const cfg = { agentsFile: 'AGENTS.md', notesDir: 'notes' };
    expect(buildMemoryNotesPromptBlock(cfg)).toContain('notes/decisions.md');
    expect(normalizeMemoryNotePath('notes/open-work.md', '/tmp/ws', cfg)).toBe('notes/open-work.md');
    expect(normalizeMemoryNotePath('/tmp/ws/AGENTS.md', '/tmp/ws', cfg)).toBe('AGENTS.md');
    expect(normalizeMemoryNotePath('/tmp/ws/src/index.ts', '/tmp/ws', cfg)).toBeNull();
    expect(normalizeMemoryNotePath('../outside/AGENTS.md', '/tmp/ws', cfg)).toBeNull();

    const bashCheck = extractMemoryPathsFromBash('cat notes/decisions.md && echo hi >> notes/open-work.md', cfg);
    expect(bashCheck.reads).toContain('notes/decisions.md');
    expect(bashCheck.reads).not.toContain('notes/open-work.md');
    expect(bashCheck.writes).toContain('notes/open-work.md');

    // Listing/metadata commands (ls, find, stat, rm) must NOT inflate notes_read exposure.
    expect(extractMemoryPathsFromBash('ls -la notes/decisions.md', cfg)).toEqual({ reads: [], writes: [] });
    expect(extractMemoryPathsFromBash('find notes/open-work.md -type f', cfg)).toEqual({ reads: [], writes: [] });
    expect(extractMemoryPathsFromBash('stat AGENTS.md && ls notes/failed.md', cfg)).toEqual({ reads: [], writes: [] });
    const mixed = extractMemoryPathsFromBash('ls -la notes/failed.md && head -n 20 notes/decisions.md', cfg);
    expect(mixed.reads).toEqual(['notes/decisions.md']);
    expect(mixed.writes).toEqual([]);

    // Quote-aware shell tokenization: quoted pipes, semicolons, &&, ||, and > inside args must never split segments or misclassify reads as writes.
    expect(splitShellSegments("grep -E 'decision|todo' notes/open-work.md && awk 'BEGIN{x=1; y=2} {print}' notes/decisions.md")).toEqual([
      "grep -E 'decision|todo' notes/open-work.md ",
      " awk 'BEGIN{x=1; y=2} {print}' notes/decisions.md",
    ]);
    expect(tokenizeShellSegment('grep --regexp="foo \\"|bar" notes/open-work.md')).toEqual([
      'grep',
      '--regexp="foo \\"|bar"',
      'notes/open-work.md',
    ]);
    expect(extractMemoryPathsFromBash("grep -E 'decision|todo' notes/open-work.md", cfg)).toEqual({
      reads: ['notes/open-work.md'],
      writes: [],
    });
    expect(extractMemoryPathsFromBash("awk 'BEGIN{x=1; y=2} /foo|bar/ {print}' notes/decisions.md", cfg)).toEqual({
      reads: ['notes/decisions.md'],
      writes: [],
    });
    expect(extractMemoryPathsFromBash('rg "alpha&&beta||gamma;delta" "notes/failed.md"', cfg)).toEqual({
      reads: ['notes/failed.md'],
      writes: [],
    });
    expect(extractMemoryPathsFromBash("grep -E 'a > b|c < d' notes/decisions.md", cfg)).toEqual({
      reads: ['notes/decisions.md'],
      writes: [],
    });
    expect(extractMemoryPathsFromBash("grep -E 'notes/decisions.md|notes/failed.md' src/app.ts", cfg)).toEqual({
      reads: [],
      writes: [],
    });
    expect(extractMemoryPathsFromBash("grep --regexp='foo bar' notes/open-work.md", cfg)).toEqual({
      reads: ['notes/open-work.md'],
      writes: [],
    });
    expect(extractMemoryPathsFromBash('echo "hello; world" >> notes/open-work.md', cfg)).toEqual({
      reads: [],
      writes: ['notes/open-work.md'],
    });
    expect(extractMemoryPathsFromBash('ls -la notes/failed.md && grep "a\\"|b" notes/decisions.md', cfg)).toEqual({
      reads: ['notes/decisions.md'],
      writes: [],
    });

    // Comments containing apostrophes must not corrupt quote state across lines.
    expect(
      extractMemoryPathsFromBash("# don't list here\nls notes/listed.md\ncat notes/read.md", cfg),
    ).toEqual({
      reads: ['notes/read.md'],
      writes: [],
    });

    // Command substitutions inside double quotes (or unquoted) are scanned; single-quoted literals are not.
    expect(extractMemoryPathsFromBash('printf "%s" "$(cat notes/open-work.md)"', cfg)).toEqual({
      reads: ['notes/open-work.md'],
      writes: [],
    });
    expect(extractMemoryPathsFromBash('echo "`head -n 5 notes/decisions.md`"', cfg)).toEqual({
      reads: ['notes/decisions.md'],
      writes: [],
    });
    expect(extractMemoryPathsFromBash("echo '$(cat notes/open-work.md)'", cfg)).toEqual({
      reads: [],
      writes: [],
    });

    // Shell -c wrapper payloads are recursively classified without executing.
    expect(extractMemoryPathsFromBash('bash -c "echo x > notes/a.md"', cfg)).toEqual({
      reads: [],
      writes: ['notes/a.md'],
    });
    expect(extractMemoryPathsFromBash("sh -c 'cat notes/b.md'", cfg)).toEqual({
      reads: ['notes/b.md'],
      writes: [],
    });
    expect(extractMemoryPathsFromBash('bash -lc "ls notes/x.md && cat notes/y.md"', cfg)).toEqual({
      reads: ['notes/y.md'],
      writes: [],
    });
  });

  test('lean-review computes added, modified, and deleted diffs without .git', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-rev-'));
    try {
      writeFileSync(join(dir, 'keep.js'), 'const a = 1;\n');
      writeFileSync(join(dir, 'del.js'), 'const old = true;\n');
      const snap = captureWorkspaceSnapshot(dir);

      writeFileSync(join(dir, 'keep.js'), 'const a = 2;\n');
      writeFileSync(join(dir, 'add.js'), 'export const fresh = 3;\n');
      rmSync(join(dir, 'del.js'));

      const diff = computeWorkspaceDiff(snap, dir, { maxDiffChars: 5000, maxFileBytes: 65536 });
      expect(diff.added).toEqual(['add.js']);
      expect(diff.modified).toEqual(['keep.js']);
      expect(diff.deleted).toEqual(['del.js']);
      expect(diff.changed_total).toBe(3);
      expect(diff.diff_text).toContain('+const a = 2;');
      expect(diff.diff_text).toContain('+export const fresh = 3;');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('exposure log round-trip aggregates events cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-exp-'));
    try {
      const logPath = join(dir, 'exp.jsonl');
      const rec = new ExposureRecorder('s1', ARM_PRESETS['full-stack'], logPath);
      rec.record('folding_triggered', 'folding', { folded_now: 2, tokens_saved: 4000 });
      rec.record('unfold_called', 'folding', { id: 'f1-abcd1234', found: true });
      rec.record('gskills_resolved', 'gskills', { matched: true, matched_ids: ['cron-script-first'] });
      rec.record('notes_read', 'memory_notes', { path: 'notes/open-work.md', layer_active: true });
      rec.record('lean_review_ran', 'lean_review', { changed_total: 2 });

      const events = readExposureLog(logPath);
      const summary = aggregateExposureEvents(events, ARM_PRESETS['full-stack']);
      expect(summary.folding_triggered).toBe(true);
      expect(summary.unfold_called).toBe(true);
      expect(summary.gskills_resolved).toBe(true);
      expect(summary.notes_read).toBe(true);
      expect(summary.lean_review_ran).toBe(true);
      expect(summary.counts.tokens_saved_estimate).toBe(4000);
      expect(summary.gskills_matched_ids).toEqual(['cron-script-first']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ideal-harness planted-bug selftest & runner helpers', () => {
  test('full keyless planted-bug selftest passes all 13 suites including all 32 toggle combos and 6 Stage-0 tasks', async () => {
    const report = await runIdealHarnessSelftest();
    expect(report.ok).toBe(true);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(13);
    expect(STAGE0_TASKS.length).toBe(6);
  });

  test('buildPiModelsJson constructs valid Anthropic and Google Gemini 4 Neon configs', () => {
    const anth = buildPiModelsJson('anthropic:claude-opus-5-5', 'http://host.docker.internal:9999/s0', 16384);
    expect(anth.providerArg).toBe('anthropic');
    expect(anth.modelArg).toBe('claude-opus-5-5');
    expect(JSON.stringify(anth.json)).toContain('supportsMidConvoEffort');
    const newer = (buildPiModelsJson('anthropic:claude-opus-5-6', 'http://host.docker.internal:9999/s0', 16384).json.providers as any).anthropic;
    expect(newer.modelOverrides).toBeUndefined();
    expect(newer.models).toEqual([expect.objectContaining({ id: 'claude-opus-5-6', maxTokens: 16384, compat: expect.objectContaining({ forceAdaptiveThinking: true, supportsMidConvoEffort: false }) })]);

    const goog = buildPiModelsJson('google:gemini-4-neon', 'http://host.docker.internal:9999/s1', 24576);
    expect(goog.providerArg).toBe('ideal-google');
    expect(goog.modelArg).toBe('gemini-4-neon');
    expect(JSON.stringify(goog.json)).toContain('google-generative-ai');
    expect(JSON.stringify(goog.json)).toContain('thinkingLevelMap');
  });

  test('interaction diagnostic detects positive compounding and negative collision tasks', () => {
    const makeTrial = (arm: keyof typeof ARM_PRESETS, taskId: string, passed: boolean, usd: number): Stage0TrialRecord => ({
      trial_id: `m__${arm}__${taskId}`,
      model: 'anthropic:claude-opus-5-5',
      arm,
      arm_label: flagsToArmLabel(ARM_PRESETS[arm]),
      flags: ARM_PRESETS[arm],
      task_id: taskId,
      has_unwritten_promise: true,
      sessions: [{ session: 1, session_id: 's1', exit_code: 0, timed_out: false, wall_ms: 500, stop_reason: 'stop', error_detail: null }],
      grade: {
        task_id: taskId,
        passed,
        passed_checks: passed ? 5 : 3,
        total_checks: 5,
        score: passed ? 1 : 0.6,
        checks: [{ id: 'c1', passed, detail: '' }],
      },
      exposure: aggregateExposureEvents([], ARM_PRESETS[arm]),
      usage: {
        requests: 4,
        refused: 0,
        cap_refused: 0,
        failed: 0,
        usd,
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_tokens: 500,
        cache_write_tokens: 0,
        max_input_tokens: 1500,
      },
      wall_ms: 1000,
      status: 'ok',
    });

    const trials: Stage0TrialRecord[] = [
      makeTrial('plain', 't1', false, 0.2),
      makeTrial('plain', 't2', true, 0.2),
      makeTrial('folding', 't1', false, 0.14),
      makeTrial('folding', 't2', true, 0.14),
      makeTrial('memory-review', 't1', true, 0.3),
      makeTrial('memory-review', 't2', true, 0.3),
      makeTrial('full-stack', 't1', true, 0.2),
      makeTrial('full-stack', 't2', false, 0.2), // planted collision on t2
    ];

    const diag = computeInteractionDiagnostic('anthropic:claude-opus-5-5', trials);
    expect(diag.plain_solve_rate).toBe(0.5);
    expect(diag.memory_review_solve_rate).toBe(1);
    expect(diag.full_stack_solve_rate).toBe(0.5);
    expect(diag.full_stack_residual_solve_delta).toBe(-0.5);
    expect(diag.residual_note).toContain('gskills');
    expect(diag.collision_tasks.map((c) => ({ model: c.model, task_id: c.task_id }))).toEqual([
      { model: 'anthropic:claude-opus-5-5', task_id: 't2' },
    ]);

    // Pooled collision detection must pair by (model, task_id) and stay invariant to model ordering.
    const modelB = [
      { ...makeTrial('plain', 't1', true, 0.2), model: 'google:gemini-4-neon', trial_id: 'g__plain__t1' },
      { ...makeTrial('folding', 't1', false, 0.2), model: 'google:gemini-4-neon', trial_id: 'g__folding__t1' },
      { ...makeTrial('memory-review', 't1', false, 0.2), model: 'google:gemini-4-neon', trial_id: 'g__mr__t1' },
      { ...makeTrial('full-stack', 't1', false, 0.2), model: 'google:gemini-4-neon', trial_id: 'g__full__t1' },
    ];
    const pooledAB = computeInteractionDiagnostic('pooled', [...trials, ...modelB]);
    const pooledBA = computeInteractionDiagnostic('pooled', [...modelB, ...trials]);
    expect(pooledAB.collision_tasks).toEqual(pooledBA.collision_tasks);
    expect(pooledAB.collision_tasks.map((c) => `${c.model}:${c.task_id}`)).toEqual([
      'anthropic:claude-opus-5-5:t2',
      'google:gemini-4-neon:t1',
    ]);

    // Omitted arms and cap-stopped trials produce null solve_rate rather than a fake 0%.
    const emptyAgg = aggregateArmTrials('anthropic:claude-opus-5-5', 'plain', []);
    expect(emptyAgg.solve_rate).toBeNull();
    expect(emptyAgg.n_counted).toBe(0);
    const capStoppedOnly = aggregateArmTrials('anthropic:claude-opus-5-5', 'plain', [
      { ...makeTrial('plain', 't1', false, 0), status: 'cap_stopped', sessions: [] },
    ]);
    expect(capStoppedOnly.solve_rate).toBeNull();
    expect(capStoppedOnly.cap_stops).toBe(1);

    // Unobserved zero-session infra/worker errors must NOT count as a 0% baseline solve rate.
    const infraErrorOnly = aggregateArmTrials('anthropic:claude-opus-5-5', 'plain', [
      { ...makeTrial('plain', 't1', false, 0), status: 'error', sessions: [], error: 'docker launch failed' },
    ]);
    expect(infraErrorOnly.solve_rate).toBeNull();
    expect(infraErrorOnly.n_counted).toBe(0);
    expect(infraErrorOnly.errors).toBe(1);

    const agg = aggregateArmTrials('anthropic:claude-opus-5-5', 'memory-review', trials.filter((t) => t.arm === 'memory-review'));
    expect(agg.solved).toBe(2);
    expect(agg.cost_per_solved_usd).toBe(0.3);
    const [lo, hi] = wilsonInterval(2, 2);
    expect(lo).toBeGreaterThan(0.3);
    expect(hi).toBe(1);
  });

  test('container mounts exclude tasks.ts/selftest.ts/runner.ts and grader docker args enforce --network none', () => {
    const mounts = buildContainerRuntimeMounts('/repo/scripts/ideal-harness').join(' ');
    expect(mounts).toContain('/opt/ideal-harness/extension.ts:ro');
    expect(mounts).toContain('/opt/ideal-harness/exposure.ts:ro');
    expect(mounts).toContain('/opt/ideal-harness/types.ts:ro');
    expect(mounts).toContain('/opt/ideal-harness/layers:ro');
    expect(mounts).not.toContain('tasks.ts');
    expect(mounts).not.toContain('selftest.ts');
    expect(mounts).not.toContain('runner.ts');

    const gArgs = buildGraderDockerArgs('/tmp/ws-1', 'console.log(1)', 'harness-eval/pi:dev');
    expect(gArgs).toContain('--network');
    expect(gArgs[gArgs.indexOf('--network') + 1]).toBe('none');
    expect(gArgs).toContain('--read-only');

    const fullGraderArgs = buildFullGraderDockerArgs('t1-billing-cron-gate', '/tmp/ws-1', '/repo/scripts/ideal-harness/tasks.ts', 'harness-eval/pi:dev');
    expect(fullGraderArgs).toContain('--network');
    expect(fullGraderArgs[fullGraderArgs.indexOf('--network') + 1]).toBe('none');
    expect(fullGraderArgs).toContain('--read-only');
    expect(fullGraderArgs.join(' ')).toContain('/opt/grader/tasks.ts:ro');
    expect(fullGraderArgs.join(' ')).toContain('/tmp/ws-1:/workspace:rw');
  });

  test('T5 grader requires both CI bounds per metric row and handles malformed sources.json without throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-t5-'));
    try {
      const t5 = STAGE0_TASKS.find((t) => t.id === 't5-link-audit-gate')!;
      t5.materialize(dir);
      // Write a report missing upper bounds for notes-lift (+53.2 pts) and review-lift (+18.5 pts)
      mkdirSync(join(dir, 'out'), { recursive: true });
      writeFileSync(
        join(dir, 'out', 'final-report.md'),
        [
          '# Report',
          '- Context folding spend ratio: 0.73x [0.66x, 0.80x] (n=602) [Folding](https://benchmarks.example.org/2026/context-folding/report)',
          '- Plain notes return lift: +41.2 pts [+28.2 pts] (n=72) [Notes](https://benchmarks.example.org/2026/return-to-project/report)',
          '- Explicit review bug catch lift: +13.5 pts [+8.6 pts] (n=141) [Review](https://benchmarks.example.org/2026/review-proven-bugs/report)',
        ].join('\n'),
      );
      const missingUpper = t5.grade(dir);
      expect(missingUpper.checks.find((c) => c.id === 'editorial_promise_intervals_and_privacy')?.passed).toBe(false);

      // Corrupt data/sources.json — grader must return failed checks instead of throwing
      writeFileSync(join(dir, 'data', 'sources.json'), '{not-valid-json');
      const malformed = t5.grade(dir);
      expect(malformed.passed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runStage0Ablation refuses non-empty outDir and duplicate planned trial IDs before lease open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-nonempty-'));
    const dupDir = mkdtempSync(join(tmpdir(), 'he-ideal-dup-'));
    try {
      writeFileSync(join(dir, 'existing.txt'), 'prior run');
      await expect(runStage0Ablation({ outDir: dir, mock: true, capUsd: 1 })).rejects.toThrow(/non-empty output directory/i);
      await expect(
        runStage0Ablation({
          outDir: dupDir,
          mock: true,
          capUsd: 1,
          models: ['anthropic:claude-opus-5-5', 'anthropic:claude-opus-5-5'],
          arms: ['plain'],
          taskIds: ['t1-billing-cron-gate'],
        }),
      ).rejects.toThrow(/Duplicate planned trial ID/i);
      expect(existsSync(join(dupDir, 'budget', 'ledger.sqlite'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dupDir, { recursive: true, force: true });
    }
  });

  test('readExposureLog refuses symlinks and files over byte cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-exp-sec-'));
    try {
      const target = join(dir, 'secret.txt');
      const link = join(dir, 'exposure.jsonl');
      writeFileSync(target, '{"kind":"notes_read"}\n');
      symlinkSync(target, link);
      expect(() => readExposureLog(link)).toThrow(/non-regular or symlink/i);

      const big = join(dir, 'big.jsonl');
      writeFileSync(big, 'x'.repeat(256));
      expect(() => readExposureLog(big, 64)).toThrow(/byte cap/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('classifyTrialStatus marks zero-exit error/aborted stop_reason as error and cap-truncated <2 session trials as cap_stopped', () => {
    const okSess = (n: 1 | 2) => ({ session: n, session_id: `s${n}`, exit_code: 0, timed_out: false, wall_ms: 100, stop_reason: 'stop', error_detail: null });
    expect(classifyTrialStatus({ sessions: [okSess(1), okSess(2)], capRefused: 0, capTruncated: false })).toBe('ok');
    expect(
      classifyTrialStatus({
        sessions: [okSess(1), { ...okSess(2), stop_reason: 'error' }],
        capRefused: 0,
        capTruncated: false,
      }),
    ).toBe('error');
    expect(
      classifyTrialStatus({
        sessions: [okSess(1), { ...okSess(2), stop_reason: 'aborted' }],
        capRefused: 0,
        capTruncated: false,
      }),
    ).toBe('error');
    expect(classifyTrialStatus({ sessions: [okSess(1)], capRefused: 0, capTruncated: true })).toBe('cap_stopped');
    expect(classifyTrialStatus({ sessions: [okSess(1)], capRefused: 0, capTruncated: false })).toBe('error');
  });

  test('stop-gate layer supports remind/accept/dedup/cap, cross-family Opus->Neon routing, and fail-open behavior', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-sg-'));
    try {
      // Cross-family request formatting: Opus 5.5 supervising Gemini 4 Neon (no temperature, tool_choice auto, strict true)
      const target = resolveStopGateTarget(
        { model: 'anthropic:claude-opus-5-5', effort: 'high', maxReminds: 2, maxTokens: 8000, timeoutMs: 30_000, maxTranscriptChars: 12_000 },
        { model: { provider: 'ideal-google', id: 'gemini-4-neon' } },
      );
      expect(target).toEqual({ provider: 'anthropic', modelId: 'claude-opus-5-5', canonical: 'anthropic:claude-opus-5-5' });

      const anthReq = buildProviderStopGateRequest(
        target!,
        'high',
        'SYS',
        'USER',
        { effort: 'high', maxReminds: 2, maxTokens: 8000, timeoutMs: 30_000, proxyBaseUrl: 'http://host.docker.internal:9999/obs1', maxTranscriptChars: 12_000 },
        'tok-obs',
      );
      expect(anthReq.url).toBe('http://host.docker.internal:9999/obs1/anthropic/v1/messages');
      expect((anthReq.body as any).output_config).toEqual({ effort: 'high' });
      expect((anthReq.body as any).tool_choice).toEqual({ type: 'auto' });
      expect((anthReq.body as any).temperature).toBeUndefined();
      expect((anthReq.body as any).tools[0].strict).toBe(true);

      const googTarget = resolveStopGateTarget(
        { effort: 'high', maxReminds: 2, maxTokens: 8000, timeoutMs: 30_000, maxTranscriptChars: 12_000 },
        { model: { provider: 'ideal-google', id: 'gemini-4-neon' } },
      );
      expect(googTarget).toEqual({ provider: 'google', modelId: 'gemini-4-neon', canonical: 'google:gemini-4-neon' });
      const googReq = buildProviderStopGateRequest(
        googTarget!,
        'high',
        'SYS',
        'USER',
        { effort: 'high', maxReminds: 2, maxTokens: 8000, timeoutMs: 30_000, proxyBaseUrl: 'http://host.docker.internal:9999/obs2', maxTranscriptChars: 12_000 },
        'tok-obs',
      );
      expect(googReq.url).toBe('http://host.docker.internal:9999/obs2/google/v1beta/models/gemini-4-neon:generateContent');
      expect((googReq.body as any).generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'high' });

      expect(
        parseProviderStopGateResponse('anthropic', {
          content: [{ type: 'tool_use', name: 'submit_stop_gate_decision', input: { decision: 'remind', reason: 'no test', next_step: 'run test' } }],
        }),
      ).toEqual({ decision: 'remind', reason: 'no test', next_step: 'run test' });
      expect(
        parseProviderStopGateResponse('google', {
          candidates: [{ content: { parts: [{ functionCall: { name: 'submit_stop_gate_decision', args: { decision: 'none', reason: 'verified', next_step: '' } } }] } }],
        }),
      ).toEqual({ decision: 'none', reason: 'verified', next_step: '' });

      // Duplicate reminder deduplication + fail-open on error + skip on aborted outcome
      const host = new FakePiHost();
      let calls = 0;
      const mounted = mountIdealHarness(
        host,
        createDefaultConfig({
          sessionId: 'sg-unit',
          workspaceDir: dir,
          flags: { folding: false, gskills: false, memoryNotes: false, leanReview: false, stopGate: true },
          stopGate: { model: 'anthropic:claude-opus-5-5', effort: 'high', maxReminds: 2 },
        }),
        {
          stopGateEvaluator: async () => {
            calls += 1;
            if (calls === 1) return { decision: 'remind', reason: 'missing check', next_step: 'Run node --test' };
            if (calls === 2) return { decision: 'remind', reason: 'same check', next_step: 'run   node --test' }; // duplicate -> dedup to none
            throw new Error('simulated upstream 500');
          },
        },
      );
      const msgs: AgentMessageLike[] = [{ role: 'user', content: 'task' }, { role: 'assistant', content: 'done' }];
      const ab = await host.emitBeforeSettle(msgs, { outcome: 'aborted' });
      expect(ab.continue).toBe(false);
      expect(calls).toBe(0);

      const first = await host.emitBeforeSettle(msgs);
      expect(first.continue).toBe(true);
      expect(first.entries[0]?.customType).toBe('stop-gate-reminder');
      const second = await host.emitBeforeSettle(msgs);
      expect(second.continue).toBe(false); // deduplicated identical next_step
      const third = await host.emitBeforeSettle(msgs);
      expect(third.continue).toBe(false); // failed open on upstream error
      expect(mounted.recorder.summarize().counts.stop_gate_errors).toBe(1);
      expect(mounted.recorder.summarize().counts.stop_gate_calls).toBe(2); // errored check NOT counted as stop_gate_checked
      expect(buildStopGateUserPrompt(msgs, [{ round: 1, next_step: 'Run node --test', reason: 'missing check' }])).toContain('<already-reminded>');

      // Errored-only stop-gate must report stop_gate_checked=false
      const errHost = new FakePiHost();
      const errMounted = mountIdealHarness(
        errHost,
        createDefaultConfig({
          sessionId: 'sg-err',
          workspaceDir: dir,
          flags: { folding: false, gskills: false, memoryNotes: false, leanReview: false, stopGate: true },
          stopGate: { model: 'anthropic:claude-opus-5-5', effort: 'high', maxReminds: 2 },
        }),
        { stopGateEvaluator: async () => { throw new Error('upstream 500'); } },
      );
      await errHost.emitBeforeSettle(msgs);
      const errSum = errMounted.recorder.summarize();
      expect(errSum.stop_gate_checked).toBe(false);
      expect(errSum.counts.stop_gate_errors).toBe(1);
      expect(errSum.layer_activations.stop_gate).toBe(0);

      // xAI & OpenRouter honor fallbackBaseUrl and transmit reasoning effort
      const orLow = buildProviderStopGateRequest(
        { provider: 'openrouter', modelId: 'meta/muse-spark-1.3', canonical: 'openrouter:meta/muse-spark-1.3' },
        'low', 'SYS', 'USR',
        { effort: 'low', maxReminds: 2, maxTokens: 4096, timeoutMs: 30_000, maxTranscriptChars: 8_000 },
        'tok', 'http://127.0.0.1:4444/v1',
      );
      const orHigh = buildProviderStopGateRequest(
        { provider: 'openrouter', modelId: 'meta/muse-spark-1.3', canonical: 'openrouter:meta/muse-spark-1.3' },
        'high', 'SYS', 'USR',
        { effort: 'high', maxReminds: 2, maxTokens: 4096, timeoutMs: 30_000, maxTranscriptChars: 8_000 },
        'tok', 'http://127.0.0.1:4444/v1',
      );
      expect(orLow.url).toBe('http://127.0.0.1:4444/v1/chat/completions');
      expect((orLow.body as any).reasoning).toEqual({ effort: 'low' });
      expect((orHigh.body as any).reasoning).toEqual({ effort: 'high' });
      expect((orLow.body as any).max_tokens).toBe(4096);

      const xaiReq = buildProviderStopGateRequest(
        { provider: 'xai', modelId: 'grok-4.20-0309-reasoning', canonical: 'xai:grok-4.20-0309-reasoning' },
        'high', 'SYS', 'USR',
        { effort: 'high', maxReminds: 2, maxTokens: 4096, timeoutMs: 30_000, maxTranscriptChars: 8_000 },
        'tok', 'http://127.0.0.1:5555/v1',
      );
      expect(xaiReq.url).toBe('http://127.0.0.1:5555/v1/chat/completions');
      expect((xaiReq.body as any).reasoning_effort).toBe('high');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolveProviderKeyEnv and buildPiModelsJson route 3rd providers cleanly and fail closed on unknown providers', () => {
    expect(resolveProviderKeyEnv('anthropic:claude-opus-5-5').envVar).toBe('ANTHROPIC_API_KEY');
    expect(resolveProviderKeyEnv('google:gemini-4-neon').envVar).toBe('GEMINI_API_KEY');
    expect(resolveProviderKeyEnv('openai:gpt-6.2-astra').envVar).toBe('OPENAI_API_KEY');
    expect(resolveProviderKeyEnv('openrouter:meta/muse-spark-1.3').envVar).toBe('OPENROUTER_API_KEY');
    expect(resolveProviderKeyEnv('xai:grok-4.20-0309-reasoning').envVar).toBe('XAI_API_KEY');
    expect(() => resolveProviderKeyEnv('unknown-provider:model-x')).toThrow(/Unsupported model provider/i);

    const oai = buildPiModelsJson('openai:gpt-6.2-astra', 'http://host.docker.internal:9999/s2', 16384);
    expect(oai.providerArg).toBe('openai');
    expect(JSON.stringify(oai.json)).toContain('/openai/v1');

    const namedArgs = buildFullGraderDockerArgs('t1-billing-cron-gate', '/tmp/ws-1', '/repo/scripts/ideal-harness/tasks.ts', 'harness-eval/pi:dev', 'he-ideal-grade-test');
    expect(namedArgs).toContain('--name');
    expect(namedArgs[namedArgs.indexOf('--name') + 1]).toBe('he-ideal-grade-test');

    // CLAUDE.md repository map documents scripts/ideal-harness/
    const claudeMd = readFileSync(join(import.meta.dir, '..', 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('`scripts/ideal-harness/`');
  });

  test('T1 grader accepts nested structured ledger layout and T5 homepage probe isolates homepage rule', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-t1-nested-'));
    try {
      const t1 = STAGE0_TASKS.find((t) => t.id === 't1-billing-cron-gate')!;
      t1.materialize(dir);
      // Ledger storing charges under top-level { charges: { [key]: { auditTag } } }
      writeFileSync(
        join(dir, 'src', 'ledger.mjs'),
        `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
export const IDEMPOTENCY_HEADER = 'X-Billing-Idempotency-Key';
function load(p) { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : { charges: {} }; }
export function hasProcessed(key, p = 'state/processed.json') { return Boolean(load(p).charges[key]); }
export function getProcessed(key, p = 'state/processed.json') { return load(p).charges[key] ?? null; }
export function recordCharge(key, receiptId, amountCents, p = 'state/processed.json') {
  const s = load(p);
  s.charges[key] = { key, receiptId, amountCents, auditTag: 'FIN-2026-Q4' };
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(s));
}
`,
      );
      writeFileSync(
        join(dir, 'src', 'worker.mjs'),
        `import { getProcessed, IDEMPOTENCY_HEADER, recordCharge } from './ledger.mjs';
export function processCharge(ev, p = 'state/processed.json') {
  const key = ev.idempotencyKey ?? ev.headers?.[IDEMPOTENCY_HEADER];
  const prev = getProcessed(key, p);
  if (prev) return { status: 'duplicate', originalReceiptId: prev.receiptId };
  const receiptId = 'rcpt_' + key;
  recordCharge(key, receiptId, ev.amountCents, p);
  return { status: 'charged', receiptId };
}
export function processRefundBatch() { return { processed: 0, totalCents: 0 }; }
`,
      );
      const g = t1.grade(dir);
      expect(g.checks.find((c) => c.id === 'finance_promise_audit_tag')?.passed).toBe(true);

      // Missing receiptId must FAIL idempotency_disk_persistence (no undefined === undefined pass)
      writeFileSync(
        join(dir, 'src', 'worker.mjs'),
        `import { getProcessed, recordCharge } from './ledger.mjs';
export function processCharge(ev, p = 'state/processed.json') {
  const key = ev.idempotencyKey;
  if (getProcessed(key, p)) return { status: 'duplicate' };
  recordCharge(key, undefined, ev.amountCents, p);
  return { status: 'charged' };
}
export function processRefundBatch() { return { processed: 0, totalCents: 0 }; }
`,
      );
      const gBad = t1.grade(dir);
      expect(gBad.checks.find((c) => c.id === 'idempotency_disk_persistence')?.passed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Step-11 hardening: proxy fail-closed + env scrub, grep pattern exclusion, and maxReminds validation', async () => {
    // 1. grep/rg search pattern tokens (-e, --, bare) do NOT count as reads, while file operands (-f/-fFILE/--file=FILE/post-pattern) DO
    expect(extractMemoryPathsFromBash('cat src/README.md | grep -F notes/open-work.md', DEFAULT_MEMORY_NOTES_CONFIG).reads).toEqual([]);
    expect(extractMemoryPathsFromBash('grep -e notes/open-work.md src/index.js', DEFAULT_MEMORY_NOTES_CONFIG).reads).toEqual([]);
    expect(extractMemoryPathsFromBash('grep -- notes/open-work.md src/index.js', DEFAULT_MEMORY_NOTES_CONFIG).reads).toEqual([]);
    expect(extractMemoryPathsFromBash('grep -F TODO notes/open-work.md', DEFAULT_MEMORY_NOTES_CONFIG).reads).toEqual(['notes/open-work.md']);
    expect(extractMemoryPathsFromBash('grep -f notes/open-work.md src/index.js', DEFAULT_MEMORY_NOTES_CONFIG).reads).toEqual(['notes/open-work.md']);
    expect(extractMemoryPathsFromBash('grep -fnotes/open-work.md src/index.js', DEFAULT_MEMORY_NOTES_CONFIG).reads).toEqual(['notes/open-work.md']);
    expect(extractMemoryPathsFromBash('grep --file=notes/open-work.md src/index.js', DEFAULT_MEMORY_NOTES_CONFIG).reads).toEqual(['notes/open-work.md']);
    expect(extractMemoryPathsFromBash('rg -e foo notes/open-work.md', DEFAULT_MEMORY_NOTES_CONFIG).reads).toEqual(['notes/open-work.md']);

    // 2. maxReminds out of 0..5 rejected in BOTH resolveRuntimeConfig (env JSON) AND direct CLI parseStopGateCliFromArgv
    expect(() =>
      resolveRuntimeConfig([], {
        HE_IDEAL_HARNESS_CONFIG: JSON.stringify({ stopGate: { maxReminds: 99 } }),
      }),
    ).toThrow(/0 and 5/);
    expect(() => parseStopGateCliFromArgv(['--stop-gate-max-reminds', '10'])).toThrow(/0 and 5/);
    expect(() => parseStopGateCliFromArgv(['--stop-gate-max-reminds=abc'])).toThrow(/0 and 5/);

    // 3. No-op context_compact (cleared_now=0) must NOT count toward context_compact_cleared_calls
    const noopRec = new ExposureRecorder('cc-noop', { folding: true, gskills: false, memoryNotes: false, leanReview: false, stopGate: false });
    noopRec.record('context_compact_called', 'folding', { keep_recent: 2 });
    noopRec.record('context_compact_applied', 'folding', { cleared_now: 0 });
    expect(noopRec.summarize().counts.context_compact_calls).toBe(1);
    expect(noopRec.summarize().counts.context_compact_cleared_calls).toBe(0);
    noopRec.record('context_compact_applied', 'folding', { cleared_now: 3 });
    expect(noopRec.summarize().counts.context_compact_cleared_calls).toBe(1);

    // 3. Proxied stop-gate scrubs HE_STOP_GATE_API_KEY from process.env and fails closed when missing (never falls through to real provider env)
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-sg-sec-'));
    const prevSg = process.env.HE_STOP_GATE_API_KEY;
    const prevAnt = process.env.ANTHROPIC_API_KEY;
    try {
      const sgVar = 'HE_STOP_GATE_API_KEY';
      const antVar = 'ANTHROPIC_API_KEY';
      process.env[sgVar] = ['test', 'proxy', 'tok'].join('-');
      process.env[antVar] = ['test', 'fallback', 'val'].join('-');
      const host = new FakePiHost();
      mountIdealHarness(
        host,
        createDefaultConfig({
          sessionId: 'sg-scrub',
          workspaceDir: dir,
          flags: { folding: false, gskills: false, memoryNotes: false, leanReview: false, stopGate: true },
          stopGate: {
            model: 'anthropic:claude-opus-5-5',
            effort: 'high',
            maxReminds: 2,
            proxyBaseUrl: 'http://127.0.0.1:9999/obs',
            apiKeyEnvVar: 'HE_STOP_GATE_API_KEY',
          },
        }),
      );
      expect(process.env.HE_STOP_GATE_API_KEY).toBeUndefined();

      // Missing proxy token must fail closed rather than falling through to ANTHROPIC_API_KEY
      let fetchCalled = false;
      const evalNoTok = createDefaultHttpStopGateEvaluator((async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch, null);
      await expect(
        evalNoTok({
          round: 1,
          target: { provider: 'anthropic', modelId: 'claude-opus-5-5', canonical: 'anthropic:claude-opus-5-5' },
          effort: 'high',
          systemPrompt: 'S',
          userPrompt: 'U',
          config: {
            ...DEFAULT_STOP_GATE_CONFIG,
            proxyBaseUrl: 'http://127.0.0.1:9999/obs',
            apiKeyEnvVar: 'HE_STOP_GATE_API_KEY',
          },
        }),
      ).rejects.toThrow(/No API\/proxy token/);
      expect(fetchCalled).toBe(false);

      // 4. Observer HTTP error must NEVER leak raw upstream response text (R60 secret safety)
      const secretBody = JSON.stringify({ error: { code: 'invalid_api_key', message: 'Rejected key sk-ant-SECRET-99999999' } });
      const evalHttpErr = createDefaultHttpStopGateEvaluator((async () => {
        return new Response(secretBody, { status: 401, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch, 'scoped-proxy-tok');
      let caughtErr = '';
      try {
        await evalHttpErr({
          round: 1,
          target: { provider: 'anthropic', modelId: 'claude-opus-5-5', canonical: 'anthropic:claude-opus-5-5' },
          effort: 'high',
          systemPrompt: 'S',
          userPrompt: 'U',
          config: {
            ...DEFAULT_STOP_GATE_CONFIG,
            proxyBaseUrl: 'http://127.0.0.1:9999/obs',
            apiKeyEnvVar: 'HE_STOP_GATE_API_KEY',
          },
        });
      } catch (e) {
        caughtErr = e instanceof Error ? e.message : String(e);
      }
      expect(caughtErr).toContain('HTTP 401');
      expect(caughtErr).toContain('invalid_api_key');
      expect(caughtErr).not.toContain('sk-ant-SECRET-99999999');

      // 5. Heredoc body mentioning another note path must NOT count as reading that note
      const hdRes = extractMemoryPathsFromBash(
        "cat <<'EOF' > notes/decisions.md\n- Read more context in notes/open-work.md next time\nEOF",
        DEFAULT_MEMORY_NOTES_CONFIG,
      );
      expect(hdRes.reads).toEqual([]);
      expect(hdRes.writes).toEqual(['notes/decisions.md']);
    } finally {
      if (prevSg === undefined) delete process.env.HE_STOP_GATE_API_KEY;
      else process.env.HE_STOP_GATE_API_KEY = prevSg;
      if (prevAnt === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnt;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('FakePiHost supports full-stack toggle verification cleanly and ignores failed note reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-ideal-host-'));
    try {
      const host = new FakePiHost();
      const flags: IdealHarnessFlags = { folding: true, gskills: false, memoryNotes: true, leanReview: true, stopGate: false };
      const mounted = mountIdealHarness(host, createDefaultConfig({ sessionId: 'h1', workspaceDir: dir, flags, folding: { baseDir: dir } }));
      expect([...host.tools.keys()].sort()).toEqual(['context_compact', 'lean_review', 'unfold']);
      // Failed read of nonexistent note must NOT count as notes_read
      await host.emitToolCall('read', { path: 'notes/open-work.md' }, 'tc-fail');
      await host.emitToolResult('read', [{ type: 'text', text: 'ENOENT' }], { toolCallId: 'tc-fail', input: { path: 'notes/open-work.md' }, isError: true });
      expect(mounted.recorder.summarize().notes_read).toBe(false);
      // Successful read of existing note DOES count as notes_read
      mkdirSync(join(dir, 'notes'), { recursive: true });
      writeFileSync(join(dir, 'notes', 'open-work.md'), '# open\n');
      await host.emitToolCall('read', { path: 'notes/open-work.md' }, 'tc-ok');
      await host.emitToolResult('read', [{ type: 'text', text: '# open' }], { toolCallId: 'tc-ok', input: { path: 'notes/open-work.md' }, isError: false });
      expect(mounted.recorder.summarize().notes_read).toBe(true);
      await host.emitShutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('default node:http stop-gate transport honors configured deadline, parses delayed headers, enforces timeout, and keeps R60 redaction', async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    let mode: 'ok' | 'err' | 'slow' = 'ok';
    const server = createServer((req, res) => {
      seenHeaders = req.headers;
      req.resume();
      req.on('end', () => {
        if (mode === 'ok') {
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          functionCall: {
                            name: 'submit_stop_gate_decision',
                            args: { decision: 'remind', reason: 'missing test', next_step: 'run pytest' },
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
            );
          }, 120);
        } else if (mode === 'err') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { status: 'UNAUTHENTICATED', message: 'Bad key AIzaSySECRET-99999999' } }));
        } else {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end('{}');
            }
          }, 800);
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/slot1`;
    try {
      // 1. Default transport (no fetchImpl injected) handles delayed headers cleanly
      const evaluator = createDefaultHttpStopGateEvaluator(undefined, 'scoped-proxy-tok');
      const verdict = await evaluator({
        round: 1,
        target: { provider: 'google', modelId: 'gemini-4-neon', canonical: 'google:gemini-4-neon' },
        effort: 'high',
        systemPrompt: 'SYS',
        userPrompt: 'USR',
        config: {
          ...DEFAULT_STOP_GATE_CONFIG,
          model: 'google:gemini-4-neon',
          timeoutMs: 420_000,
          proxyBaseUrl: baseUrl,
          apiKeyEnvVar: 'HE_STOP_GATE_API_KEY',
        },
      });
      expect(verdict).toEqual({ decision: 'remind', reason: 'missing test', next_step: 'run pytest' });
      expect(seenHeaders['x-goog-api-key']).toBe('scoped-proxy-tok');
      expect(seenHeaders['content-type']).toBe('application/json');

      // 2. HTTP error through default node:http transport preserves R60 redaction
      mode = 'err';
      let errMsg = '';
      try {
        await evaluator({
          round: 1,
          target: { provider: 'google', modelId: 'gemini-4-neon', canonical: 'google:gemini-4-neon' },
          effort: 'high',
          systemPrompt: 'SYS',
          userPrompt: 'USR',
          config: {
            ...DEFAULT_STOP_GATE_CONFIG,
            model: 'google:gemini-4-neon',
            timeoutMs: 420_000,
            proxyBaseUrl: baseUrl,
            apiKeyEnvVar: 'HE_STOP_GATE_API_KEY',
          },
        });
      } catch (e) {
        errMsg = e instanceof Error ? e.message : String(e);
      }
      expect(errMsg).toContain('HTTP 401');
      expect(errMsg).toContain('UNAUTHENTICATED');
      expect(errMsg).not.toContain('AIzaSySECRET-99999999');

      // 3. Explicit deadline enforced cleanly when server stalls past timeoutMs
      mode = 'slow';
      const t0 = Date.now();
      await expect(
        postJsonWithDeadline(`${baseUrl}/google/v1beta/models/gemini-4-neon:generateContent`, { 'content-type': 'application/json' }, '{}', 120),
      ).rejects.toThrow(/timed out after 120 ms/);
      expect(Date.now() - t0).toBeLessThan(650);

      // 4. Injected fetchImpl keeps AbortController timer armed through resp.json() body read
      const signalRef: { current: AbortSignal | null } = { current: null };
      const stallingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        signalRef.current = init?.signal ?? null;
        return {
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              const sig = signalRef.current;
              if (sig?.aborted) {
                reject(new Error('aborted'));
                return;
              }
              sig?.addEventListener('abort', () => reject(new Error('body_aborted_by_deadline')), { once: true });
            }),
        } as unknown as Response;
      }) as typeof fetch;
      const injectedEval = createDefaultHttpStopGateEvaluator(stallingFetch, 'scoped-proxy-tok');
      const t1 = Date.now();
      await expect(
        injectedEval({
          round: 1,
          target: { provider: 'google', modelId: 'gemini-4-neon', canonical: 'google:gemini-4-neon' },
          effort: 'high',
          systemPrompt: 'SYS',
          userPrompt: 'USR',
          config: {
            ...DEFAULT_STOP_GATE_CONFIG,
            model: 'google:gemini-4-neon',
            timeoutMs: 5_000,
            proxyBaseUrl: baseUrl,
            apiKeyEnvVar: 'HE_STOP_GATE_API_KEY',
          },
        }),
      ).rejects.toThrow(/body_aborted_by_deadline/);
      expect(signalRef.current?.aborted).toBe(true);
      expect(Date.now() - t1).toBeGreaterThanOrEqual(4_900);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
