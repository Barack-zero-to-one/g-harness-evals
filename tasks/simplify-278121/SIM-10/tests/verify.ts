#!/usr/bin/env bun
/** Separate verifier entrypoint for SIM-10 (S2_multifile_mandatory_review). */
import { readFileSync } from 'node:fs';
import { getTaskById } from '../../../../scripts/simplify-278121/tasks.ts';
import type { WorldEventRecord, WorldStateSnapshot } from '../../../../scripts/simplify-278121/types.ts';

if (import.meta.main) {
  const [workspaceDir, statePath, eventsPath] = process.argv.slice(2);
  if (!workspaceDir || !statePath) {
    console.error('usage: bun verify.ts <workspaceDir> <state.json> [events.jsonl]');
    process.exit(2);
  }
  const task = getTaskById("SIM-10");
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as WorldStateSnapshot;
  const events: WorldEventRecord[] = eventsPath
    ? readFileSync(eventsPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as WorldEventRecord)
    : [];
  const result = task.verify(workspaceDir, state, events);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.pass ? 0 : 1);
}
