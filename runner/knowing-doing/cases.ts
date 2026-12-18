// Split task-pack loader and SHA-256 manifest verifier for tasks/repo/knowing-doing-v1/dev/.
// Enforces:
//   - Every world.json and rubric.json matches its recorded SHA-256 digest in MANIFEST.json.
//   - tree_sha256 matches the sorted canonical file digest list.
//   - Zero forbidden rubric/truth keys exist inside any world.json.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { RunnerError } from '../errors.ts';
import { assertCleanWorldSpec } from '../../world/knowing-doing/sim.ts';
import type { CaseBundle, CaseKey, WorldSpec } from '../../world/knowing-doing/types.ts';

export const DEFAULT_DEV_SPLIT_DIR = resolve(import.meta.dir, '../../tasks/repo/knowing-doing-v1/dev');

export interface DevManifest {
  schema_version: 2;
  task_set: string;
  split: string;
  cases: string[];
  files: Record<string, string>;
  tree_sha256: string;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function computeManifestTreeSha256(files: Record<string, string>): string {
  const lines = Object.keys(files)
    .sort()
    .map((k) => `${k}:${files[k]}`)
    .join('\n') + '\n';
  return sha256Text(lines);
}

export function verifyDevManifest(splitDir = DEFAULT_DEV_SPLIT_DIR): {
  ok: true;
  manifest: DevManifest;
  caseCount: number;
  treeSha256: string;
} {
  const manifestPath = join(splitDir, 'MANIFEST.json');
  if (!existsSync(manifestPath)) {
    throw new RunnerError('HE-KD-MANIFEST-001', `missing dev manifest at ${manifestPath}`);
  }
  let manifest: DevManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as DevManifest;
  } catch (err) {
    throw new RunnerError('HE-KD-MANIFEST-001', `unreadable dev manifest ${manifestPath}: ${(err as Error).message}`);
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    manifest.schema_version !== 2 ||
    typeof manifest.task_set !== 'string' ||
    manifest.task_set.trim().length === 0 ||
    typeof manifest.split !== 'string' ||
    manifest.split.trim().length === 0 ||
    !Array.isArray(manifest.cases) ||
    !manifest.files ||
    typeof manifest.files !== 'object' ||
    Array.isArray(manifest.files)
  ) {
    throw new RunnerError('HE-KD-MANIFEST-001', `invalid dev manifest schema at ${manifestPath}`);
  }

  const rootAbs = resolve(splitDir);
  const seenCases = new Set<string>();
  for (const caseId of manifest.cases) {
    if (typeof caseId !== 'string' || !caseId || caseId.includes('..') || caseId.includes('/') || caseId.includes('\\')) {
      throw new RunnerError('HE-KD-MANIFEST-001', `invalid caseId in dev manifest: ${JSON.stringify(caseId)}`);
    }
    if (seenCases.has(caseId)) {
      throw new RunnerError('HE-KD-MANIFEST-001', `duplicate caseId in dev manifest: ${caseId}`);
    }
    seenCases.add(caseId);
    const worldKey = `${caseId}/world.json`;
    const rubricKey = `${caseId}/rubric.json`;
    if (!Object.hasOwn(manifest.files, worldKey) || !Object.hasOwn(manifest.files, rubricKey)) {
      throw new RunnerError(
        'HE-KD-MANIFEST-001',
        `dev manifest case ${caseId} is missing required world.json or rubric.json entry in manifest.files`,
      );
    }
  }

  for (const [relPath, expectedHash] of Object.entries(manifest.files)) {
    if (typeof expectedHash !== 'string' || !expectedHash) {
      throw new RunnerError('HE-KD-MANIFEST-001', `invalid manifest digest for ${relPath}`);
    }
    if (!relPath || isAbsolute(relPath)) {
      throw new RunnerError('HE-KD-MANIFEST-001', `manifest path must be relative: ${relPath}`);
    }
    const absPath = resolve(rootAbs, relPath);
    if (!absPath.startsWith(rootAbs + sep)) {
      throw new RunnerError('HE-KD-MANIFEST-001', `manifest path escapes or targets splitDir root: ${relPath}`);
    }
    if (!existsSync(absPath)) {
      throw new RunnerError('HE-KD-MANIFEST-001', `manifest entry missing on disk: ${relPath}`);
    }
    let raw: string;
    try {
      raw = readFileSync(absPath, 'utf8');
    } catch (err) {
      throw new RunnerError('HE-KD-MANIFEST-001', `unreadable manifest entry ${relPath}: ${(err as Error).message}`);
    }
    const actualHash = sha256Text(raw);
    if (actualHash !== expectedHash) {
      throw new RunnerError(
        'HE-KD-MANIFEST-001',
        `SHA-256 mismatch for ${relPath}: expected ${expectedHash}, got ${actualHash}`,
      );
    }
    if (relPath.endsWith('/world.json')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new RunnerError('HE-KD-MANIFEST-001', `invalid JSON in ${relPath}: ${(err as Error).message}`);
      }
      try {
        assertCleanWorldSpec(parsed);
      } catch (err) {
        throw new RunnerError('HE-KD-MANIFEST-001', `${relPath}: ${(err as Error).message}`);
      }
    }
  }

  const computedTree = computeManifestTreeSha256(manifest.files);
  if (computedTree !== manifest.tree_sha256) {
    throw new RunnerError(
      'HE-KD-MANIFEST-001',
      `dev manifest tree_sha256 mismatch: expected ${manifest.tree_sha256}, computed ${computedTree}`,
    );
  }

  return {
    ok: true,
    manifest,
    caseCount: manifest.cases.length,
    treeSha256: computedTree,
  };
}

export function loadDevCases(splitDir = DEFAULT_DEV_SPLIT_DIR): CaseBundle[] {
  const { manifest } = verifyDevManifest(splitDir);
  const bundles: CaseBundle[] = [];
  const seenWorldIds = new Set<string>();
  for (const caseId of manifest.cases) {
    const worldRel = `${caseId}/world.json`;
    const keyRel = `${caseId}/rubric.json`;
    const worldRaw = readFileSync(join(splitDir, worldRel), 'utf8');
    const keyRaw = readFileSync(join(splitDir, keyRel), 'utf8');
    let world: WorldSpec;
    let key: CaseKey;
    try {
      world = JSON.parse(worldRaw) as WorldSpec;
      key = JSON.parse(keyRaw) as CaseKey;
    } catch (err) {
      throw new RunnerError('HE-KD-MANIFEST-001', `invalid JSON in case ${caseId}: ${(err as Error).message}`);
    }
    assertCleanWorldSpec(world);
    if (key.schemaVersion !== 2 || key.caseId !== world.id) {
      throw new RunnerError(
        'HE-KD-MANIFEST-001',
        `case key mismatch for ${caseId}: key.caseId=${key.caseId}, world.id=${world.id}`,
      );
    }
    if (seenWorldIds.has(world.id)) {
      throw new RunnerError('HE-KD-MANIFEST-001', `duplicate world.id in dev manifest cases: ${world.id}`);
    }
    seenWorldIds.add(world.id);
    bundles.push({
      world,
      key,
      worldSha256: manifest.files[worldRel]!,
      keySha256: manifest.files[keyRel]!,
    });
  }
  return bundles;
}

export function loadDevCase(caseId: string, splitDir = DEFAULT_DEV_SPLIT_DIR): CaseBundle {
  const cases = loadDevCases(splitDir);
  const found = cases.find((c) => c.world.id === caseId);
  if (!found) {
    throw new RunnerError(
      'HE-KD-MANIFEST-001',
      `unknown knowing-doing dev case ${JSON.stringify(caseId)}; available: ${cases.map((c) => c.world.id).join(', ')}`,
    );
  }
  return found;
}
