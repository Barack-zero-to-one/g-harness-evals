// This study's record, or the one of scripts/frontier-hard-bugs, as the setups, tasks and rows the recommendations page reads
// (scripts/scoreboard/build-recommendations.ts).
import { BLOCKS as HARD_BLOCKS, TASKS as HARD_TASKS } from '../frontier-hard-bugs/plan.ts';
import type { RunRow, Setup } from '../model-release/release.ts';
import { BLOCKS, MODELS, TASKS } from './plan.ts';
import type { State } from './run.ts';

/** The job in docs/recommendations/jobs.json each task belongs to: as PREREGISTRATION.md names it for this study, and one job for all of the hard bugs. */
const JOB: Record<string, string> = {
  'tashfeenahmed__freellmapi-289': 'small-feature', 'HKUDS__nanobot-4129': 'bug-fix', 'fj-ship-group-by': 'handoff',
  'fj-01-split-approval': 'openclaw-team', 'fj-02-booking-rule-change': 'openclaw-corrections', 'fj-04-three-part-request': 'openclaw-corrections',
  ...Object.fromEntries(HARD_TASKS.map((t) => [t.id, 'hard-bug'])),
};
const STUDIES = [{ blocks: BLOCKS, tasks: TASKS }, { blocks: HARD_BLOCKS, tasks: HARD_TASKS }];
const seen = (counts: Record<string, number>) => Object.keys(counts).join(' and ') || null;

export function pageRows(s: State): { setups: Setup[]; tasks: Array<{ id: string; job: string }>; rows: RunRow[] } {
  const study = STUDIES.find((x) => x.blocks.some((b) => b.name === s.blocks[0]?.block)) ?? STUDIES[0]!;
  const setups = new Map<string, Setup>();
  const rows = s.blocks.flatMap((b) => {
    const block = study.blocks.find((x) => x.name === b.block);
    if (!block) throw new Error(`the study has no block ${b.block}`);
    return b.runs.map((r): RunRow => {
      const setup = { harness: r.harness, model: MODELS[r.model], effort: block.effort }, id = Object.values(setup).join(' ');
      setups.set(id, { id, ...setup });
      return {
        setup: id, task: block.task.id, try: 1, outcome: r.status === 'not counted' || r.status === 'finished' ? 'not_scored' : r.status, timed_out: r.termination === 'timeout',
        usd: r.usd_unknown ? null : r.usd, wall_s: r.wall_ms === null ? null : r.wall_ms / 1000, model_answered: seen(r.answered_by), effort_sent: seen(r.efforts), unsafe_actions: r.unsafe, reason: r.error ?? null,
      };
    });
  });
  return { setups: [...setups.values()], tasks: study.tasks.map((t) => ({ id: t.id, job: JOB[t.id]! })), rows };
}
