/**
 * Separate real interactive-path capability & blocker audit plus cross-harness
 * equivalent-interaction matrix (explicitly distinguishing unsupported from untested).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  CrossHarnessInteractionRow,
  InteractivePathBlocker,
  InteractivePathCheckReport,
} from './types.ts';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');

export function checkRealInteractivePath(repoRoot = REPO_ROOT): InteractivePathCheckReport {
  const adapterSh = 'harnesses/claude-code/adapter.sh';
  const sdkDriverTs = 'harnesses/claude-code/sdk-driver.ts';
  const launchWorkersSh = 'harnesses/claude-code/capture/launch-workers.sh';
  const pinJson = 'harnesses/claude-code/pin.json';

  const missingFiles: string[] = [];
  const readSafe = (rel: string) => {
    const full = join(repoRoot, rel);
    if (!existsSync(full)) {
      missingFiles.push(rel);
      return '';
    }
    return readFileSync(full, 'utf8');
  };

  const adapterSrc = readSafe(adapterSh);
  const sdkSrc = readSafe(sdkDriverTs);
  const workersSrc = readSafe(launchWorkersSh);

  const usesDashP = /\bclaude\s+-p\b/.test(adapterSrc);
  const usesResumeFlag = /flag=--resume/.test(adapterSrc);
  const usesBypassPermissionsCli = /--permission-mode\s+bypassPermissions/.test(adapterSrc);
  const usesBypassPermissionsSdk =
    /permissionMode:\s*'bypassPermissions'/.test(sdkSrc) &&
    /allowDangerouslySkipPermissions:\s*true/.test(sdkSrc);
  const usesBypassPermissionsWorkers = /--permission-mode\s+bypassPermissions/.test(workersSrc);
  const hasInteractivePtyDriver = /\bpty\b|node-pty|script\s+-q|--permission-prompt-tool/.test(adapterSrc + sdkSrc);
  const hasSdkCanUseToolHandler = /\bcanUseTool\b/.test(sdkSrc);

  const ptyProbe = spawnSync(
    'python3',
    ['-c', 'import os, pty; m, s = pty.openpty(); os.close(m); os.close(s); print("OK")'],
    { encoding: 'utf8', timeout: 5_000 },
  );
  const ptyAllocatable = ptyProbe.status === 0 && ptyProbe.stdout.trim() === 'OK';

  const claudeWhich = spawnSync('which', ['claude'], { encoding: 'utf8', timeout: 5_000 });
  const claudeBinaryOnPath = claudeWhich.status === 0 && claudeWhich.stdout.trim().length > 0;

  const dockerInfo = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  const dockerDaemonReachable = dockerInfo.status === 0 && dockerInfo.stdout.trim().length > 0;

  let claudeDockerImagePresent = false;
  if (dockerDaemonReachable) {
    const img = spawnSync('docker', ['images', '-q', 'harness-eval/claude-code'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    claudeDockerImagePresent = img.status === 0 && img.stdout.trim().length > 0;
  }

  const blockers: InteractivePathBlocker[] = [];

  if (missingFiles.length > 0) {
    blockers.push({
      code: 'CC-ADAPTER-FILE-MISSING',
      location: missingFiles.join(', '),
      detail: `Required Claude Code adapter file(s) missing or unreadable under ${repoRoot}: ${missingFiles.join(', ')}`,
    });
  }

  if (usesDashP) {
    blockers.push({
      code: 'CC-HEADLESS-DASH-P',
      location: `${adapterSh}:880-890`,
      detail:
        'Claude Code adapter invokes single-shot headless `claude -p` with a static stdin prompt file; no mid-turn interactive input queue exists, so `queued_command` prompt attachments are never emitted.',
    });
  }
  if (usesBypassPermissionsCli || usesBypassPermissionsSdk || usesBypassPermissionsWorkers) {
    blockers.push({
      code: 'CC-BYPASS-PERMISSIONS',
      location: `${adapterSh}:880-883, ${sdkDriverTs}:56-57, ${launchWorkersSh}:57`,
      detail:
        'All three Claude Code execution paths pass bypassPermissions; tool calls are auto-approved without pausing for user rejection feedback, so tool-denial reasons are never emitted.',
    });
  }
  if (!hasInteractivePtyDriver && !hasSdkCanUseToolHandler) {
    blockers.push({
      code: 'CC-NO-INTERACTIVE-RESPONDER',
      location: `${adapterSh}, ${sdkDriverTs}`,
      detail:
        'Neither a PTY TUI driver nor an Agent SDK canUseTool / streaming input-format responder is wired, so interactive AskUserQuestion answers and human tool-denial reasons cannot be scripted in live turns.',
    });
  }
  if (!claudeBinaryOnPath && !claudeDockerImagePresent) {
    blockers.push({
      code: 'CC-RUNTIME-NOT-BUILT-ON-HOST',
      location: 'harnesses/claude-code/Dockerfile',
      detail:
        'No local claude CLI binary on PATH and harness-eval/claude-code Docker image is not pre-built on this host (live CLI execution also requires a mock or real Anthropic Messages endpoint).',
    });
  }

  return {
    checkedAtUtc: new Date().toISOString(),
    claudeAdapterPaths: { adapterSh, sdkDriverTs, launchWorkersSh, pinJson },
    observedHeadlessFlags: {
      usesDashP,
      usesResumeFlag,
      usesBypassPermissionsCli,
      usesBypassPermissionsSdk,
      usesBypassPermissionsWorkers,
      hasInteractivePtyDriver,
      hasSdkCanUseToolHandler,
    },
    hostCapabilities: {
      ptyAllocatable,
      claudeBinaryOnPath,
      dockerDaemonReachable,
      claudeDockerImagePresent,
    },
    interactiveCaptureReady: blockers.length === 0,
    blockers,
  };
}

export const CROSS_HARNESS_INTERACTION_MATRIX: CrossHarnessInteractionRow[] = [
  {
    harness: 'claude-code',
    adapterPath: 'harnesses/claude-code/adapter.sh:880-886',
    midTurnQueued: 'supported_untested',
    toolDenialReason: 'supported_untested',
    interactiveQuestion: 'supported_untested',
    sessionEndCapture: 'partial_plain_only',
    notes: 'CLI TUI supports all 3 interactive events; adapter uses headless -p --permission-mode bypassPermissions.',
  },
  {
    harness: 'codex',
    adapterPath: 'harnesses/codex/adapter.sh:5-11,626',
    midTurnQueued: 'untested',
    toolDenialReason: 'untested',
    interactiveQuestion: 'unsupported',
    sessionEndCapture: 'partial_plain_only',
    notes: 'Claude Code JSONL shapes unsupported; Codex native steering, approval denial, and originator attribution untested.',
  },
  {
    harness: 'hermes',
    adapterPath: 'harnesses/hermes/adapter.sh:5-8',
    midTurnQueued: 'unsupported',
    toolDenialReason: 'unsupported',
    interactiveQuestion: 'supported_untested',
    sessionEndCapture: 'untested',
    notes: 'Hermes clarify tool-result exists in transcript parsers but is untested in harness-evals; no SessionEnd hook wired.',
  },
  {
    harness: 'openclaw',
    adapterPath: 'harnesses/openclaw/adapter.sh:5-8',
    midTurnQueued: 'untested',
    toolDenialReason: 'untested',
    interactiveQuestion: 'unsupported',
    sessionEndCapture: 'untested',
    notes: 'Adapter runs headless openclaw agent exec / --local with no SessionEnd capture hook.',
  },
  {
    harness: 'qm',
    adapterPath: 'harnesses/qm/adapter.sh:13,357-363',
    midTurnQueued: 'untested',
    toolDenialReason: 'untested',
    interactiveQuestion: 'untested',
    sessionEndCapture: 'untested',
    notes: 'Static command-policy deny is tested (qp-09), but human denial feedback -> memory recall is untested.',
  },
  {
    harness: 'pi',
    adapterPath: 'harnesses/pi/adapter.sh:247',
    midTurnQueued: 'unsupported',
    toolDenialReason: 'unsupported',
    interactiveQuestion: 'unsupported',
    sessionEndCapture: 'untested',
    notes: 'Headless pi --mode json with no interactive denial or transcript capture hook.',
  },
  {
    harness: 'cursor',
    adapterPath: 'harnesses/cursor/adapter.sh:6',
    midTurnQueued: 'unsupported',
    toolDenialReason: 'untested',
    interactiveQuestion: 'unsupported',
    sessionEndCapture: 'untested',
    notes: 'Headless agent -p with no SessionEnd transcript capture hook.',
  },
  {
    harness: 'dsh',
    adapterPath: 'harnesses/dsh/adapter.sh:213',
    midTurnQueued: 'unsupported',
    toolDenialReason: 'untested',
    interactiveQuestion: 'unsupported',
    sessionEndCapture: 'untested',
    notes: 'Runs --profile headless --approval-policy never, suppressing interactive approval prompts.',
  },
  {
    harness: 'harness-zero',
    adapterPath: 'harnesses/harness-zero/zero.ts',
    midTurnQueued: 'unsupported',
    toolDenialReason: 'unsupported',
    interactiveQuestion: 'unsupported',
    sessionEndCapture: 'unsupported',
    notes: 'Minimal single-loop control harness without interactive prompts or transcript hooks.',
  },
  {
    harness: 'knowing-doing-min',
    adapterPath: 'harnesses/knowing-doing-min/min-harness.ts',
    midTurnQueued: 'unsupported',
    toolDenialReason: 'unsupported',
    interactiveQuestion: 'unsupported',
    sessionEndCapture: 'unsupported',
    notes: 'Minimal single-episode control harness without interactive prompts or transcript hooks.',
  },
];
