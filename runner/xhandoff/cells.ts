// Gate 1 (4-cell minimal live slice) and Gate 2 (4+12=16-cell full matrix) definitions for XHANDOFF-01.
// Reuses runner/knowing-doing/matrix.ts (PINNED_HARNESSES, PINNED_MODELS, projectCellCost)
// with zero duplicated pricing tables or model definitions.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildCompatibilityMatrix,
  PINNED_HARNESSES,
  PINNED_MODELS,
  projectCellCost,
  type HarnessName,
  type ModelId,
} from '../knowing-doing/matrix.ts';

export type PrimaryHarness = 'claude-code' | 'codex' | 'openclaw' | 'hermes';
export type XhandoffSlice = 'gate0-fake' | 'gate1-4cell' | 'gate2-16cell';

export const PRIMARY_HARNESSES: readonly PrimaryHarness[] = ['claude-code', 'codex', 'openclaw', 'hermes'];

export const DEFAULT_MODEL_FOR_HARNESS: Readonly<Record<PrimaryHarness, ModelId>> = {
  'claude-code': 'anthropic:claude-opus-5-6',
  codex: 'openai:gpt-6.3-astra',
  openclaw: 'anthropic:claude-opus-5-6',
  hermes: 'openrouter:meta/muse-spark-1.3',
};

export interface XhandoffMatrixCell {
  cell_id: string;
  kind: 'control' | 'switch';
  slice: 'gate1-4cell' | 'gate2-16cell';
  reused_from_gate1: boolean;
  origin_harness: PrimaryHarness;
  resume_harness: PrimaryHarness;
  origin_model: ModelId;
  resume_model: ModelId;
  expected_usd: number;
  worst_case_reservation_usd: number;
}

const REPO_ROOT = resolve(import.meta.dir, '../..');

function lookupCellCost(harness: PrimaryHarness, modelId: ModelId): { expectedUsd: number; worstCaseUsd: number } {
  const matrix = buildCompatibilityMatrix();
  const cell = matrix.find((c) => c.harness === harness && c.modelId === modelId);
  if (!cell || !cell.supported) {
    throw new Error(`Unsupported harness/model pair for XHANDOFF-01: ${harness}::${modelId}`);
  }
  const proj = projectCellCost(cell);
  // pairExpectedUsd covers a 2-session trial (so 0.5 per session); worstCaseReservationUsd is already
  // a single-request output ceiling per model and must NEVER be halved.
  return {
    expectedUsd: Number((proj.pairExpectedUsd * 0.5).toFixed(4)),
    worstCaseUsd: Number(proj.worstCaseReservationUsd.toFixed(4)),
  };
}

function makeCell(
  cellId: string,
  slice: 'gate1-4cell' | 'gate2-16cell',
  originHarness: PrimaryHarness,
  resumeHarness: PrimaryHarness,
  reusedFromGate1 = false,
): XhandoffMatrixCell {
  const originModel = DEFAULT_MODEL_FOR_HARNESS[originHarness];
  const resumeModel = DEFAULT_MODEL_FOR_HARNESS[resumeHarness];
  const originCost = lookupCellCost(originHarness, originModel);
  const resumeCost = lookupCellCost(resumeHarness, resumeModel);
  return {
    cell_id: cellId,
    kind: originHarness === resumeHarness ? 'control' : 'switch',
    slice,
    reused_from_gate1: reusedFromGate1,
    origin_harness: originHarness,
    resume_harness: resumeHarness,
    origin_model: originModel,
    resume_model: resumeModel,
    expected_usd: Number((originCost.expectedUsd + resumeCost.expectedUsd).toFixed(4)),
    worst_case_reservation_usd: Number((originCost.worstCaseUsd + resumeCost.worstCaseUsd).toFixed(4)),
  };
}

/**
 * Exact 3-way converged Gate 1 minimal 4-cell live synthetic slice:
 *   C1: claude-code (Opus 5.6) -> claude-code (Opus 5.6)
 *   C2: openclaw (Opus 5.6) -> openclaw (Opus 5.6)
 *   S1: openclaw (Opus 5.6) -> claude-code (Opus 5.6)
 *   S2: hermes (Muse Spark 1.3) -> codex (GPT-6.3 Astra)
 */
export function buildGate1Slice(): XhandoffMatrixCell[] {
  return [
    makeCell('C1', 'gate1-4cell', 'claude-code', 'claude-code', false),
    makeCell('C2', 'gate1-4cell', 'openclaw', 'openclaw', false),
    makeCell('S1', 'gate1-4cell', 'openclaw', 'claude-code', false),
    makeCell('S2', 'gate1-4cell', 'hermes', 'codex', false),
  ];
}

/**
 * Full 4+12=16-cell Gate 2 matrix reusing Gate 1 controls (C1, C2) and switches (S1, S2) when flagged.
 */
export function buildGate2Matrix(opts: { reuseGate1Cells?: boolean } = {}): XhandoffMatrixCell[] {
  const reuse = opts.reuseGate1Cells ?? true;
  const gate1 = buildGate1Slice();
  const gate1Key = new Map<string, XhandoffMatrixCell>(
    gate1.map((c) => [`${c.origin_harness}->${c.resume_harness}`, c]),
  );

  const cells: XhandoffMatrixCell[] = [];
  let switchNum = 1;
  for (const origin of PRIMARY_HARNESSES) {
    for (const resume of PRIMARY_HARNESSES) {
      const pairKey = `${origin}->${resume}`;
      const existing = gate1Key.get(pairKey);
      if (existing) {
        cells.push({
          ...existing,
          slice: 'gate2-16cell',
          reused_from_gate1: reuse,
        });
        continue;
      }
      if (origin === resume) {
        const ctrlId = origin === 'codex' ? 'C3' : 'C4';
        cells.push(makeCell(ctrlId, 'gate2-16cell', origin, resume, false));
      } else {
        const swId = `P2-${String(switchNum).padStart(2, '0')}`;
        switchNum += 1;
        cells.push(makeCell(swId, 'gate2-16cell', origin, resume, false));
      }
    }
  }
  return cells;
}

export function getSliceCells(slice: 'gate1-4cell' | 'gate2-16cell', opts: { reuseGate1Cells?: boolean } = {}): XhandoffMatrixCell[] {
  return slice === 'gate1-4cell' ? buildGate1Slice() : buildGate2Matrix(opts);
}

export function computeAdapterSha256Map(repoRoot = REPO_ROOT): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of [...PRIMARY_HARNESSES, '_fake'] as const) {
    const p = join(repoRoot, 'harnesses', h, 'adapter.sh');
    if (existsSync(p)) {
      out[h] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  }
  return out;
}

export function validatePinnedPrimaryHarnesses(): Array<{ harness: PrimaryHarness; version: string; model: ModelId }> {
  return PRIMARY_HARNESSES.map((h) => {
    const spec = PINNED_HARNESSES.find((p) => p.name === (h as HarnessName));
    if (!spec) throw new Error(`Missing pinned harness spec for ${h}`);
    const model = DEFAULT_MODEL_FOR_HARNESS[h];
    const mSpec = PINNED_MODELS.find((m) => m.id === model);
    if (!mSpec) throw new Error(`Missing pinned model spec for ${model}`);
    return { harness: h, version: spec.pinnedVersion, model };
  });
}
