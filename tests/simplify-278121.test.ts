import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSimplifySelftest } from '../scripts/simplify-278121/selftest.ts';
import { ALL_TASKS, STAGE0_TASKS } from '../scripts/simplify-278121/tasks.ts';
import { buildStage0Schedule } from '../scripts/simplify-278121/runner.ts';

const REPO_ROOT = join(import.meta.dir, '..');

describe('SIMPLIFY-278121 offline orchestration harness', () => {
  test('passes complete keyless 30-task + 8-mutation (M1-M8) selftest', async () => {
    const report = await runSimplifySelftest();
    expect(report.failed).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.tasks_verified).toBe(30);
    expect(report.mutations_verified).toEqual(['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8']);
  });

  test('Stage-0 schedule covers exact 60 trials (24 Opus + 18 Neon + 18 Particle-1)', () => {
    const sched = buildStage0Schedule();
    expect(sched.length).toBe(60);
    expect(sched.filter((s) => s.model === 'anthropic:claude-opus-5-5').length).toBe(24);
    expect(sched.filter((s) => s.model === 'google:gemini-4-neon').length).toBe(18);
    expect(sched.filter((s) => s.model === 'particle:particle-1').length).toBe(18);
    expect(sched.filter((s) => s.attempt === 2).length).toBe(6);
    expect(STAGE0_TASKS.map((t) => t.id)).toEqual(['SIM-01', 'SIM-06', 'SIM-12', 'SIM-16', 'SIM-22', 'SIM-27']);
  });

  test('materialized Harbor task folders exist cleanly for all 30 tasks with zero solve.sh', () => {
    for (const t of ALL_TASKS) {
      const dir = join(REPO_ROOT, 'tasks', 'simplify-278121', t.id);
      expect(existsSync(join(dir, 'instruction.md'))).toBe(true);
      expect(existsSync(join(dir, 'task.toml'))).toBe(true);
      expect(existsSync(join(dir, 'solution', 'reference.json'))).toBe(true);
      expect(existsSync(join(dir, 'planted-bug', 'mutation.json'))).toBe(true);
      expect(existsSync(join(dir, 'tests', 'verify.ts'))).toBe(true);
      expect(existsSync(join(dir, 'solution', 'solve.sh'))).toBe(false);
      const toml = readFileSync(join(dir, 'task.toml'), 'utf8');
      expect(toml).toContain(`id = "${t.id}"`);
    }
  });
});
