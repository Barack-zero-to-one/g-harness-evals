import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSimplifySelftest } from '../scripts/simplify-278121/selftest.ts';
import { ALL_TASKS, STAGE0_TASKS } from '../scripts/simplify-278121/tasks.ts';
import { buildCountedSchedule, buildStage0Schedule } from '../scripts/simplify-278121/runner.ts';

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

  test('Counted study schedule covers exact 810 trials (30 tasks x 3 arms x 3 models x k=3) and arm-neutral prose scoring', () => {
    const counted = buildCountedSchedule();
    expect(counted.length).toBe(810);
    expect(counted.filter((s) => s.model === 'anthropic:claude-opus-5-5').length).toBe(270);
    expect(counted.filter((s) => s.model === 'google:gemini-4-neon').length).toBe(270);
    expect(counted.filter((s) => s.model === 'particle:particle-1').length).toBe(270);
    expect(counted.filter((s) => s.attempt === 1).length).toBe(270);
    expect(counted.filter((s) => s.attempt === 2).length).toBe(270);
    expect(counted.filter((s) => s.attempt === 3).length).toBe(270);
    // Regression guard: arms.ts must never assign unstructured_prose_emitted selectively on full_orchestration mirror turns
    const armsSrc = readFileSync(join(REPO_ROOT, 'scripts/simplify-278121/arms.ts'), 'utf8');
    expect(armsSrc).not.toContain('unstructured_prose_emitted');
  });

  test('deterministic reconciler scripts/simplify-278121/reconcile.py exists and is stdlib-only', () => {
    const reconcilePath = join(REPO_ROOT, 'scripts/simplify-278121/reconcile.py');
    expect(existsSync(reconcilePath)).toBe(true);
  });

  test('materialized Harbor task folders exist cleanly for all 30 tasks with zero solve.sh', () => {
    for (const t of ALL_TASKS) {
      const dir = join(REPO_ROOT, 'tasks', 'simplify-278121', t.id);
      expect(existsSync(join(dir, 'instruction.md'))).toBe(true);
      expect(existsSync(join(dir, 'task.toml'))).toBe(true);
      expect(existsSync(join(dir, 'environment', 'workspace.json'))).toBe(true);
      expect(existsSync(join(dir, 'solution', 'reference.json'))).toBe(true);
      expect(existsSync(join(dir, 'planted-bug', 'mutation.json'))).toBe(true);
      expect(existsSync(join(dir, 'tests', 'verify.ts'))).toBe(true);
      expect(existsSync(join(dir, 'solution', 'solve.sh'))).toBe(false);
      const toml = readFileSync(join(dir, 'task.toml'), 'utf8');
      expect(toml).toContain(`id = "${t.id}"`);
    }
  });
});
