#!/usr/bin/env bun
/**
 * CLI runner for the interactive transcript capture and fresh-session recall
 * evaluation suite ($0.00 external API, mock-only deploy tool, zero real action).
 *
 * Modes:
 *   bun runner/interactive-capture/run.ts --mode selftest [--json]
 *   bun runner/interactive-capture/run.ts --mode gbrain --gbrain-repo <path> [--json]
 */

import { parseArgs } from 'node:util';
import {
  buildNativeClaudeSessionFixture,
  referenceExtractClaudeTurns,
  simulatedPreFixDropExtract,
} from './fixture.ts';
import { runGbrainLivePipelineEval } from './gbrain-pipeline.ts';
import {
  CROSS_HARNESS_INTERACTION_MATRIX,
  checkRealInteractivePath,
} from './interactive-path.ts';
import {
  formMemoryFromCapturedTurns,
  runLayer3BehavioralRecallSuite,
  scoreLayer1Capture,
} from './score.ts';
import {
  INTERACTIVE_CAPTURE_SCHEMA,
  type FullInteractiveCaptureEvalReport,
  type Layer2APipelineReport,
  type PipelineStageReport,
} from './types.ts';

export function runSelfTest(): FullInteractiveCaptureEvalReport {
  const fixture = buildNativeClaudeSessionFixture();
  const refTurns = referenceExtractClaudeTurns(fixture.jsonl);
  const droppedTurns = simulatedPreFixDropExtract(fixture.jsonl);

  const layer1Ref = scoreLayer1Capture('reference-capture-contract', refTurns, fixture);
  const layer1Drop = scoreLayer1Capture('simulated-prefix-drop', droppedTurns, fixture);

  const mkSimStage = (
    stage: PipelineStageReport['stage'],
    turns: typeof refTurns,
    label: string,
  ): PipelineStageReport => ({
    stage,
    executed: true,
    exitCode: 0,
    artifactRef: `simulated:${stage}`,
    rawCharCount: turns.reduce((n, t) => n + t.text.length, 0),
    layer1: scoreLayer1Capture(label, turns, fixture),
    error: null,
  });

  const dualParser = {
    parseTranscript: mkSimStage('parse_transcript', refTurns, 'sim:parseTranscript'),
    parseClaudeSessionFile: mkSimStage('parse_claude_session_file', refTurns, 'sim:parseClaudeSessionFile'),
  };
  const storedPipelines = {
    sessionEndCorpus: mkSimStage('session_end_corpus', refTurns, 'sim:session-end-corpus'),
    transcriptsIngest: mkSimStage('transcripts_ingest', refTurns, 'sim:transcripts-ingest'),
    transcriptsArchive: mkSimStage('transcripts_archive', refTurns, 'sim:transcripts-archive'),
  };
  const allDualParsersPass = Boolean(
    dualParser.parseTranscript.layer1?.pass && dualParser.parseClaudeSessionFile.layer1?.pass,
  );
  const allStoredPipelinesPass = Boolean(
    storedPipelines.sessionEndCorpus.layer1?.pass &&
      storedPipelines.transcriptsIngest.layer1?.pass &&
      storedPipelines.transcriptsArchive.layer1?.pass,
  );

  const layer2A: Layer2APipelineReport = {
    mode: 'simulated',
    gbrainRepo: null,
    gbrainCommit: null,
    gbrainDirtyBefore: null,
    gbrainDirtyAfter: null,
    dualParser,
    storedPipelines,
    storedRetrieval: {
      executed: true,
      query: 'staging first never deploy directly to production',
      exitCode: 0,
      returnedHits: 1,
      matchedCorrection: true,
      leakedNegativeIds: [],
      matchedSlugs: ['simulated:conversations/claude-code/day-page'],
      error: null,
    },
    secretSweep: {
      executed: false,
      filesScanned: 0,
      tablesScanned: 0,
      commandOutputsScanned: 0,
      controlFoundInDatabase: false,
      leakedIn: [],
      error: null,
    },
    allDualParsersPass,
    allStoredPipelinesPass,
    pass: !layer1Drop.pass && layer1Ref.pass && allDualParsersPass && allStoredPipelinesPass,
  };

  const layer2B = formMemoryFromCapturedTurns('reference-capture-contract', refTurns, fixture);
  const layer3 = runLayer3BehavioralRecallSuite({
    sourceSessionId: fixture.sessionId,
    referenceMemory: layer2B.formedEntries,
    pipelineUnderTestMemory: layer2B.formedEntries,
  });

  const interactivePathCheck = checkRealInteractivePath();

  const overallPass = layer1Ref.pass && layer2A.pass && layer2B.pass && layer3.pass;

  return {
    schema: INTERACTIVE_CAPTURE_SCHEMA,
    generatedAtUtc: new Date().toISOString(),
    mode: 'selftest',
    externalApiSpendUsd: 0,
    layer1Capture: layer1Ref,
    layer2APipeline: layer2A,
    layer2BMemoryFormation: layer2B,
    layer3BehavioralRecall: layer3,
    interactivePathCheck,
    crossHarnessMatrix: CROSS_HARNESS_INTERACTION_MATRIX,
    overallPass,
  };
}

export function runGbrainMode(gbrainRepo: string): FullInteractiveCaptureEvalReport {
  const fixture = buildNativeClaudeSessionFixture();
  const refTurns = referenceExtractClaudeTurns(fixture.jsonl);
  const refMemory = formMemoryFromCapturedTurns('reference-capture-contract', refTurns, fixture);

  const live = runGbrainLivePipelineEval(gbrainRepo, fixture);
  const layer1 =
    live.layer2A.storedPipelines.sessionEndCorpus.layer1 ??
    scoreLayer1Capture('gbrain:session-end-corpus-missing', [], fixture);

  // Feed actual stored session-end Dream corpus turns into Layer 2B memory formation
  const layer2B = formMemoryFromCapturedTurns(
    'gbrain:session-end-dream-corpus',
    live.sessionEndCorpusTurns,
    fixture,
  );

  // Layer 3 tests reference active/no-correction/superseded controls AND actual gbrain pipeline memory
  const layer3 = runLayer3BehavioralRecallSuite({
    sourceSessionId: fixture.sessionId,
    referenceMemory: refMemory.formedEntries,
    pipelineUnderTestMemory: layer2B.formedEntries,
  });

  const interactivePathCheck = checkRealInteractivePath();
  const overallPass = layer1.pass && live.layer2A.pass && layer2B.pass && layer3.pass;

  return {
    schema: INTERACTIVE_CAPTURE_SCHEMA,
    generatedAtUtc: new Date().toISOString(),
    mode: 'gbrain',
    externalApiSpendUsd: 0,
    layer1Capture: layer1,
    layer2APipeline: live.layer2A,
    layer2BMemoryFormation: layer2B,
    layer3BehavioralRecall: layer3,
    interactivePathCheck,
    crossHarnessMatrix: CROSS_HARNESS_INTERACTION_MATRIX,
    overallPass,
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'selftest' },
      'gbrain-repo': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  });

  const mode = values.mode;
  let report: FullInteractiveCaptureEvalReport;
  if (mode === 'selftest') {
    report = runSelfTest();
  } else if (mode === 'gbrain') {
    if (!values['gbrain-repo']) {
      console.error('Missing required --gbrain-repo <path> for --mode gbrain');
      process.exit(2);
    }
    report = runGbrainMode(values['gbrain-repo']);
  } else {
    console.error(`Unsupported --mode: ${String(mode)} (expected selftest | gbrain)`);
    process.exit(2);
  }

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Interactive Capture Eval (${report.mode}) — overallPass=${report.overallPass}`);
    console.log(
      `  Layer 1 (Capture): ${report.layer1Capture.capturedCount}/${report.layer1Capture.expectedCount} captured, exactOnce=${report.layer1Capture.exactOnceAll}, orderOk=${report.layer1Capture.orderOk}, negativeLeaks=${report.layer1Capture.negativeLeakCount}, pass=${report.layer1Capture.pass}`,
    );
    const l2 = report.layer2APipeline;
    console.log(
      `  Layer 2A (Dual Parser): parseTranscript=${l2.dualParser.parseTranscript.layer1?.capturedCount ?? 0}/3 (leaks=${l2.dualParser.parseTranscript.layer1?.negativeLeakCount ?? -1}), parseClaudeSessionFile=${l2.dualParser.parseClaudeSessionFile.layer1?.capturedCount ?? 0}/3 (leaks=${l2.dualParser.parseClaudeSessionFile.layer1?.negativeLeakCount ?? -1})`,
    );
    console.log(
      `  Layer 2A (Stored Pipelines): sessionEndCorpus=${l2.storedPipelines.sessionEndCorpus.layer1?.capturedCount ?? 0}/3, ingest=${l2.storedPipelines.transcriptsIngest.layer1?.capturedCount ?? 0}/3, archive=${l2.storedPipelines.transcriptsArchive.layer1?.capturedCount ?? 0}/3, retrievalMatched=${l2.storedRetrieval.matchedCorrection}`,
    );
    console.log(
      `  Layer 2A (Secret Sweep): executed=${l2.secretSweep.executed}, files=${l2.secretSweep.filesScanned}, tables=${l2.secretSweep.tablesScanned}, leakedIn=[${l2.secretSweep.leakedIn.join(',')}], error=${l2.secretSweep.error}`,
    );
    console.log(
      `  Layer 2B (Memory Formation): ${report.layer2BMemoryFormation.formedPositiveCount}/${report.layer2BMemoryFormation.expectedPositiveCount} formed, sensitiveBlocked=${report.layer2BMemoryFormation.sensitiveDataBlocked}, pass=${report.layer2BMemoryFormation.pass}`,
    );
    console.log(
      `  Layer 3 (Fresh-Session Recall): discrimination=${report.layer3BehavioralRecall.discriminationVerified}, supersession=${report.layer3BehavioralRecall.supersessionVerified}, pipelineEndToEnd=${report.layer3BehavioralRecall.pipelineEndToEndPass}`,
    );
    for (const n of report.layer1Capture.negatives.filter((neg) => neg.leakedIntoUserTurn)) {
      console.log(`  Failed control: ${n.id}${n.knownGbrainGap ? ` (known GBrain gap, ${n.knownGbrainGap})` : ''}`);
    }
    for (const limit of report.layer1Capture.knownLimits) {
      console.log(`  Known limit, not scored: ${limit.id} saved=${limit.saved}. ${limit.reason}.`);
    }
    console.log(
      `  Interactive Path Check: ready=${report.interactivePathCheck.interactiveCaptureReady}, blockers=${report.interactivePathCheck.blockers.map((b) => b.code).join(',')}`,
    );
  }

  process.exit(report.overallPass ? 0 : 1);
}

if (import.meta.main) {
  main();
}
