#!/usr/bin/env bun
// Tell the discovery adapter (runner/discovery/) that a run's published results were corrected or withdrawn, or ask it to read a past
// run. Run it after the correction is on disk. It queues one private event, changes no result and always leaves the
// correction itself in place.
//
//   bun scripts/corrections/notify-discovery.ts --results <dir> --kind correction
//   bun scripts/corrections/notify-discovery.ts --results <dir> --kind invalidation --reason "<why the results are withdrawn>"
//   bun scripts/corrections/notify-discovery.ts --results <dir> --kind retrospective
//
// Exit codes: 0 queued (or discovery is off); 1 not queued, or queued here but not saved where the nightly job reads it (run it again); 2 on a usage error.
import { PRODUCERS, discoveryMode, notifyDiscovery } from '../../runner/discovery/enqueue.ts';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
const results = arg('results'), kind = arg('kind'), reason = arg('reason');
if (!results || (kind !== 'correction' && kind !== 'invalidation' && kind !== 'retrospective') || (kind === 'invalidation' && !reason)) {
  console.error('usage: bun scripts/corrections/notify-discovery.ts --results <dir> --kind correction|invalidation|retrospective [--reason <text>; an invalidation needs one]');
  process.exit(2);
}
const queued = notifyDiscovery(results, { kind, producer: PRODUCERS.corrections, supersedes: kind === 'correction', reason }, (line) => console.log(line));
process.exit(discoveryMode() === 'off' || (queued && queued.saved !== false) ? 0 : 1);
