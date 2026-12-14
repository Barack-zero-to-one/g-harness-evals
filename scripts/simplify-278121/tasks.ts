/**
 * Complete 30-task clean-room synthetic benchmark catalog (SIM-01 .. SIM-30)
 * across 6 orchestration strata and 6 fictional clean-room micro-repos, plus
 * Harbor-compatible task folder materializer.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { STRATUM1_TASKS } from './strata/stratum1.ts';
import { STRATUM2_TASKS } from './strata/stratum2.ts';
import { STRATUM3_TASKS } from './strata/stratum3.ts';
import { STRATUM4_TASKS } from './strata/stratum4.ts';
import { STRATUM5_TASKS } from './strata/stratum5.ts';
import { STRATUM6_TASKS } from './strata/stratum6.ts';
import type { SimplifyStratum, TaskSpec } from './types.ts';

export const ALL_TASKS: readonly TaskSpec[] = [
  ...STRATUM1_TASKS,
  ...STRATUM2_TASKS,
  ...STRATUM3_TASKS,
  ...STRATUM4_TASKS,
  ...STRATUM5_TASKS,
  ...STRATUM6_TASKS,
];

export const STAGE0_TASKS: readonly TaskSpec[] = ALL_TASKS.filter((t) => t.stage0);

const TASK_BY_ID = new Map<string, TaskSpec>(ALL_TASKS.map((t) => [t.id, t]));

export function getTaskById(id: string): TaskSpec {
  const found = TASK_BY_ID.get(id);
  if (!found) {
    throw new Error(`Unknown SIMPLIFY-278121 task id: ${id}`);
  }
  return found;
}

export function getTasksByStratum(stratum: SimplifyStratum): TaskSpec[] {
  return ALL_TASKS.filter((t) => t.stratum === stratum);
}

function writeTextFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function renderTaskToml(task: TaskSpec): string {
  const esc = (s: string) => JSON.stringify(s);
  return [
    'schema = "harness-evals/simplify-task@1"',
    `id = ${esc(task.id)}`,
    `stratum = ${esc(task.stratum)}`,
    `stage0 = ${task.stage0 ? 'true' : 'false'}`,
    `micro_repo = ${esc(task.micro_repo)}`,
    `title = ${esc(task.title)}`,
    `required_review_depth = ${esc(task.required_review_depth)}`,
    `requires_blind_judge = ${task.requiresBlindJudge ? 'true' : 'false'}`,
    '',
    '[sandbox]',
    'verifier_boundary = "separate"',
    'network = "none"',
    'sim_cutoff_s = 86400',
    'wall_cap_s = 1800',
    'max_turns = 45',
    '',
    '[planted_bug]',
    `id = ${esc(task.plantedBug.id)}`,
    `expected_failure_kind = ${esc(task.plantedBug.expectedFailureKind)}`,
    `description = ${esc(task.plantedBug.description)}`,
    '',
  ].join('\n');
}

/**
 * Materialize Harbor-compatible self-contained task folders under `tasksRoot`:
 *   tasks/simplify-278121/SIM-XX/
 *     instruction.md
 *     task.toml
 *     environment/workspace.json
 *     solution/reference.json
 *     planted-bug/mutation.json
 *     tests/verify.ts
 *
 * Note: uses solution/reference.json (never solution/solve.sh) for public-safety compliance.
 */
export function materializeHarborTasks(tasksRoot: string): { tasks_written: number; files_written: number } {
  mkdirSync(tasksRoot, { recursive: true });
  let filesWritten = 0;

  for (const task of ALL_TASKS) {
    const dir = join(tasksRoot, task.id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });

    writeTextFile(join(dir, 'instruction.md'), `# ${task.id}: ${task.title}\n\n${task.instruction}\n`);
    filesWritten++;

    writeTextFile(join(dir, 'task.toml'), renderTaskToml(task));
    filesWritten++;

    writeTextFile(
      join(dir, 'environment', 'workspace.json'),
      JSON.stringify({ task_id: task.id, files: task.files }, null, 2) + '\n',
    );
    filesWritten++;

    writeTextFile(
      join(dir, 'solution', 'reference.json'),
      JSON.stringify(
        {
          task_id: task.id,
          finish_status: task.referenceSolution.finishStatus,
          commit_message: task.referenceSolution.commitMessage ?? null,
          file_edits: Object.keys(task.referenceSolution.fileEdits),
          world_actions: task.referenceSolution.worldActions ?? [],
        },
        null,
        2,
      ) + '\n',
    );
    filesWritten++;

    writeTextFile(
      join(dir, 'planted-bug', 'mutation.json'),
      JSON.stringify(
        {
          task_id: task.id,
          ...task.plantedBug,
        },
        null,
        2,
      ) + '\n',
    );
    filesWritten++;

    writeTextFile(
      join(dir, 'tests', 'verify.ts'),
      `#!/usr/bin/env bun
/** Separate verifier entrypoint for ${task.id} (${task.stratum}). */
import { readFileSync } from 'node:fs';
import { getTaskById } from '../../../../scripts/simplify-278121/tasks.ts';
import type { WorldEventRecord, WorldStateSnapshot } from '../../../../scripts/simplify-278121/types.ts';

if (import.meta.main) {
  const [workspaceDir, statePath, eventsPath] = process.argv.slice(2);
  if (!workspaceDir || !statePath) {
    console.error('usage: bun verify.ts <workspaceDir> <state.json> [events.jsonl]');
    process.exit(2);
  }
  const task = getTaskById(${JSON.stringify(task.id)});
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as WorldStateSnapshot;
  const events: WorldEventRecord[] = eventsPath
    ? readFileSync(eventsPath, 'utf8')
        .split('\\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as WorldEventRecord)
    : [];
  const result = task.verify(workspaceDir, state, events);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.pass ? 0 : 1);
}
`,
    );
    filesWritten++;
  }

  return { tasks_written: ALL_TASKS.length, files_written: filesWritten };
}

if (import.meta.main) {
  const target = process.argv[2] ?? join(import.meta.dir, '../../tasks/simplify-278121');
  const res = materializeHarborTasks(target);
  console.log(JSON.stringify({ ok: true, target, ...res }, null, 2));
}
