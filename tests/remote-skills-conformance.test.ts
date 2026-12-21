import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWorker, localSkillDirsEmpty, removeWorker } from '../runner/remote-skills-conformance/client.ts';
import { EXPECTED } from '../runner/remote-skills-conformance/expected.ts';
import { FIXTURE } from '../runner/remote-skills-conformance/fixture.ts';
import { PLANTED, runPromptEgressControls, runSlice } from '../runner/remote-skills-conformance/run.ts';
import type { Subject } from '../runner/remote-skills-conformance/slices.ts';
import { PROMPT_EGRESS_CHECK, SLICE_FINISHED, SLICE_IDS } from '../runner/remote-skills-conformance/slices.ts';

const subject: Subject = { fixture: FIXTURE, expected: EXPECTED };

describe('remote-skills conformance: slices', () => {
  for (const id of SLICE_IDS) {
    test(`${id} passes on the reference mock`, async () => {
      const r = await runSlice(id, subject);
      expect(r.failed_checks).toEqual([]);
      expect(r.checks_total).toBeGreaterThan(0);
    });
  }
});

describe('remote-skills conformance: planted defects', () => {
  for (const p of PLANTED) {
    const defect = 'server' in p ? p.server : p.client;
    test(`${p.slice} catches ${defect}`, async () => {
      const r = await runSlice(p.slice, 'server' in p ? { ...subject, serverFaults: [p.server] } : { ...subject, clientFaults: [p.client] });
      expect(r.passed).toBe(false);
      expect(r.failed_checks.map((c) => c.id)).toContain(p.check);
      expect(r.failed_checks.map((c) => c.id)).not.toContain(SLICE_FINISHED);
    });
  }

  test('every slice has at least one defect it catches', () => {
    expect([...new Set(PLANTED.map((p) => p.slice))].sort()).toEqual([...SLICE_IDS].sort());
  });
});

describe('remote-skills conformance: prompt egress controls', () => {
  test('a clean and a leaking client reach the same boundary and differ only in prompt bytes', async () => {
    const { positive, negative } = await runPromptEgressControls(subject);
    expect(positive.boundary_reached).toBe(true);
    expect(positive.observed!.prompt_bytes_sent_remotely).toBe(0);
    expect(positive.failed_checks).toEqual([]);
    expect(negative.boundary_reached).toBe(true);
    expect(negative.observed!.prompt_bytes_sent_remotely).toBeGreaterThan(0);
    expect(negative.failed_checks).toEqual([PROMPT_EGRESS_CHECK]);
  });
});

describe('remote-skills conformance: independence', () => {
  test('a wrong declared digest fails manifest equality', async () => {
    const expected = structuredClone(EXPECTED);
    expected.roles.role_worker_b.eligible[0].content_digest = `sha256:${'0'.repeat(64)}`;
    const r = await runSlice('S0', { ...subject, expected });
    expect(r.failed_checks.map((c) => c.id)).toContain('role_worker_b: raw pages equal the declared manifest');
  });

  test('the canary marker exists only in the served asset', () => {
    const { marker, asset_path } = EXPECTED.canary;
    const holders = FIXTURE.skills.flatMap((s) => s.files).filter((f) => f.text.includes(marker)).map((f) => f.path);
    expect(holders).toEqual([asset_path]);
    for (const file of ['client.ts', 'mock-server.ts', 'slices.ts']) {
      expect(readFileSync(join(import.meta.dir, '../runner/remote-skills-conformance', file), 'utf8')).not.toContain(marker);
    }
  });

  test('a worker with a local skill does not count as clean', () => {
    const worker = createWorker();
    try {
      expect(localSkillDirsEmpty(worker)).toBe(true);
      for (const dir of worker.skillDirs) {
        mkdirSync(dir, { recursive: true });
        expect(localSkillDirsEmpty(worker)).toBe(true);
      }
      writeFileSync(join(worker.skillDirs[0], 'SKILL.md'), 'local');
      expect(localSkillDirsEmpty(worker)).toBe(false);
    } finally {
      removeWorker(worker);
    }
  });
});
