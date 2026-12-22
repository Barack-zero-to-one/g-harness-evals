// The read-only analyst: a pure function from a run's blinded trials to proposed findings. It opens no file, calls no model and
// writes nothing; the adapter (worker.ts) supplies the scope, the pins and the audiences and decides what is stored. It never
// sees a grade, so two readings of the same actions with opposite verdicts give the same findings.
//
// What it reads: each trial's counts (model requests, failed calls, tokens, turns) and, where the world's event log is still
// beside the results, the sequence of tool calls. It does not read replies, so whether a retrieved page reached the
// model stays an evidence gap in every record.
import type { BlindArm, BlindRun, BlindTrial } from './evidence.ts';
import type { FindingContribution } from './contract.ts';

/** Fixed before the first historical run was analysed. A change is a new adapter version. */
export const THRESHOLDS = {
  /** Two arms on one model: median requests at least this many times apart... */
  effort_ratio: 2,
  /** ...on at least this share of their shared tasks, of which there are at least min_tasks. */
  effort_task_share: 0.6,
  min_tasks: 5,
  /** One arm repeating one task: the longest attempt makes at least this many times the requests of the shortest... */
  spread_ratio: 2,
  /** ...on at least this share of its repeated tasks (at least min_tasks). */
  spread_task_share: 0.25,
  /** Trials that finished after a failed model call or a failed turn, and trials that finished with a turn never sent. */
  min_hidden: 2,
  /** Input tokens not read from the cache, over trials of at least min_requests requests. */
  uncached_share: 0.5,
  uncached_trial_share: 0.5,
  min_requests: 5,
  /** The same read with the same answer, with no write in between. */
  repeated_read: 3,
} as const;

type Fields = Pick<FindingContribution, 'expected' | 'observed' | 'alternatives' | 'proposed_change' | 'falsifying_control' | 'synthetic_disproof' | 'next_decision'>;
export interface Proposal extends Fields {
  job: string;
  mechanism: string;
  boundary: string;
  /** Which evidence supports it: the trial records, or the tool-call logs. */
  channel: 'record' | 'trace';
  eligible: number;
  /** Trials of those the channel had a measurement for. */
  measured: number;
  /** The measurements it rests on, as MEASURES keys: only an analysis that has them all again can withdraw it. */
  basis: string[];
}
export interface AnalystOutput {
  proposals: Proposal[];
  urgent_flags: Array<{ code: string; trials: number }>;
  evidence_gaps: string[];
  channels: Record<'record' | 'trace', { measured: number; complete: boolean }>;
  /** Every measurement this analysis had. */
  seen: string[];
  arms: Array<{ arm: string; eligible: number; measured: number; traced: number }>;
}

const MEASURES = { usage: (t: BlindTrial) => !!t.usage, cache: (t: BlindTrial) => !!t.usage && t.usage.cached_tokens !== null, turns: (t: BlindTrial) => !!t.turns, calls: (t: BlindTrial) => !!t.calls };
const measuresOf = (ts: BlindTrial[], ...kinds: Array<keyof typeof MEASURES>) => ts.flatMap((t) => kinds.filter((k) => MEASURES[k](t)).map((k) => `${k}:${t.key}`));
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const groupBy = <T>(xs: T[], key: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]); return m; };
const f1 = (n: number) => n.toFixed(1);
const pct = (n: number, d: number) => `${Math.round((100 * n) / d)}%`;
const CONTROL = 'tests/eval-feature-finding-runner.test.ts, planted and clean synthetic runs';

export function analyze(run: BlindRun): AnalystOutput {
  const found = new Map<string, Proposal>();
  const propose = (p: Proposal) => {
    const id = `${p.job}|${p.mechanism}|${p.boundary}`;
    const prior = found.get(id);
    if (!prior || p.measured > prior.measured) found.set(id, p);
  };
  const byArm = groupBy(run.trials, (t) => t.arm);
  const arms = [...run.arms].sort((a, b) => (a.id < b.id ? -1 : 1));
  const trialsOf = (a: BlindArm) => byArm.get(a.id) ?? [];
  const requests = (ts: BlindTrial[]) => ts.flatMap((t) => (t.usage && t.usage.requests > 0 ? [t.usage.requests] : []));

  for (let i = 0; i < arms.length; i++) for (let j = i + 1; j < arms.length; j++) matchedEffort(arms[i]!, arms[j]!);
  for (const arm of arms) { spread(arm); hiddenFailures(arm); missingTurns(arm); resentContext(arm); repeatedReads(arm); }

  function matchedEffort(a: BlindArm, b: BlindArm) {
    if (a.model !== b.model) return;
    const differs = [...(a.harness === b.harness ? [] : ['harness']), ...[...new Set([...Object.keys(a.settings), ...Object.keys(b.settings)])].filter((k) => a.settings[k] !== b.settings[k]).sort()];
    if (!differs.length) return;
    const ta = groupBy(trialsOf(a), (t) => t.task), tb = groupBy(trialsOf(b), (t) => t.task);
    const pairs = [...ta.keys()].sort().flatMap((task) => { const x = requests(ta.get(task)!), y = requests(tb.get(task) ?? []); return x.length && y.length ? [{ a: median(x), b: median(y) }] : []; });
    if (pairs.length < THRESHOLDS.min_tasks) return;
    for (const [more, less, ratios] of [[a, b, pairs.map((p) => p.a / p.b)], [b, a, pairs.map((p) => p.b / p.a)]] as Array<[BlindArm, BlindArm, number[]]>) {
      const over = ratios.filter((r) => r >= THRESHOLDS.effort_ratio).length;
      if (over / pairs.length < THRESHOLDS.effort_task_share) continue;
      const name = (x: BlindArm, y: BlindArm) => (x.harness === y.harness ? `${x.harness} (${differs.join(', ')})` : x.harness);
      const eligible = trialsOf(more).length + trialsOf(less).length;
      propose({
        job: 'finish-the-same-task-in-fewer-model-requests', mechanism: 'extra-model-requests-on-matched-tasks',
        boundary: more.harness === less.harness ? `${more.model}|${more.harness}|${differs.join('+')}` : `${more.model}|${more.harness}-over-${less.harness}`,
        channel: 'record', eligible, measured: requests(trialsOf(more)).length + requests(trialsOf(less)).length, basis: measuresOf([...trialsOf(more), ...trialsOf(less)], 'usage'),
        expected: 'On one model and one task, two setups need a similar number of model requests.',
        observed: `${name(more, less)} made at least ${THRESHOLDS.effort_ratio} times the model requests of ${name(less, more)} on ${over} of ${pairs.length} shared tasks (median ratio ${f1(median(ratios))}), on ${more.model}.`,
        alternatives: [`The two setups differ in ${differs.join(', ')}${differs.length > 1 ? ', so the cause is confounded' : ''}.`, 'The extra requests may buy a higher solve rate; this analysis does not see grades.', 'One setup may batch several tool calls into one request.'],
        proposed_change: `Find the step ${name(more, less)} repeats that ${name(less, more)} does not need, and make the shorter path the default.`,
        falsifying_control: 'Compare solve rates on the same shared tasks: if the longer path solves clearly more of them, the extra requests are not waste.',
        synthetic_disproof: `Two synthetic arms with equal request counts give no finding (${CONTROL}).`,
        next_decision: 'Read a matched pair of traces, one per setup, and name the first step at which they part.',
      });
    }
  }

  function spread(arm: BlindArm) {
    const tasks = [...groupBy(trialsOf(arm), (t) => t.task).values()].map(requests).filter((r) => r.length >= 2);
    const wide = tasks.filter((r) => Math.max(...r) >= THRESHOLDS.spread_ratio * Math.min(...r));
    if (tasks.length < THRESHOLDS.min_tasks || wide.length / tasks.length < THRESHOLDS.spread_task_share) return;
    propose({
      job: 'repeat-a-known-task-by-its-shortest-known-path', mechanism: 'request-count-spread-across-identical-attempts', boundary: `${arm.model}|${arm.harness}`,
      channel: 'record', eligible: trialsOf(arm).length, measured: requests(trialsOf(arm)).length, basis: measuresOf(trialsOf(arm), 'usage'),
      expected: 'Repeating one task with nothing changed takes about the same number of model requests.',
      observed: `On ${wide.length} of ${tasks.length} repeated tasks (${pct(wide.length, tasks.length)}), ${arm.harness} on ${arm.model} made at least ${THRESHOLDS.spread_ratio} times as many requests in its longest attempt as in its shortest.`,
      alternatives: ['The short attempts may have stopped early or skipped a step.', 'Provider sampling alone can vary the path.'],
      proposed_change: 'Keep the shortest successful path of a task and offer it at the start of the next attempt at the same task.',
      falsifying_control: 'Rerun the repeated tasks with the short path offered, with an ordinary summary offered, and with nothing: if the spread and the solve rate do not move, drop the idea.',
      synthetic_disproof: `Synthetic attempts of equal length give no finding (${CONTROL}).`,
      next_decision: 'Check whether the short attempts also passed before building anything.',
    });
  }

  function hiddenFailures(arm: BlindArm) {
    const ts = trialsOf(arm), hit = ts.filter((t) => t.completed && ((t.usage?.failures ?? 0) > 0 || (t.turns?.failed ?? 0) > 0));
    if (hit.length < THRESHOLDS.min_hidden) return;
    propose({
      job: 'know-when-a-finished-task-lost-a-model-call-or-a-turn', mechanism: 'failure-absorbed-by-a-completed-trial', boundary: `${arm.model}|${arm.harness}`,
      channel: 'record', eligible: ts.length, measured: requests(ts).length, basis: measuresOf(ts, 'usage', 'turns'),
      expected: 'A trial recorded as completed had no failed model call and no failed turn, or says so.',
      observed: `${hit.length} of ${ts.length} trials of ${arm.harness} on ${arm.model} ended as completed after ${hit.reduce((n, t) => n + (t.usage?.failures ?? 0), 0)} failed model calls and ${hit.reduce((n, t) => n + (t.turns?.failed ?? 0), 0)} failed turns.`,
      alternatives: ['A retry may have recovered everything, at a cost in time only.', 'The failures may come from the provider, not the harness.'],
      proposed_change: 'Report recovered failures beside the completed status, and tell the user when a turn was lost.',
      falsifying_control: 'Compare the final world state of these trials with matched trials without a failure: no difference means the recovery is complete.',
      synthetic_disproof: `Synthetic completed trials without a failure give no finding (${CONTROL}).`,
      next_decision: 'Read what the user saw after the failed call in two of these trials.',
    });
  }

  function missingTurns(arm: BlindArm) {
    const ts = trialsOf(arm), hit = ts.filter((t) => t.completed && t.turns && t.turns.run < t.turns.planned);
    if (hit.length < THRESHOLDS.min_hidden) return;
    propose({
      job: 'answer-every-message-the-user-sent', mechanism: 'completed-with-planned-turns-never-run', boundary: `${arm.model}|${arm.harness}`,
      channel: 'record', eligible: ts.length, measured: ts.filter((t) => t.turns).length, basis: measuresOf(ts, 'turns'),
      expected: 'A completed trial ran every planned turn.',
      observed: `${hit.length} of ${ts.length} trials of ${arm.harness} on ${arm.model} ended as completed with fewer turns run than planned.`,
      alternatives: ['The runner may have ended the trial on purpose.'],
      proposed_change: 'Give a trial with a turn never run its own termination, and tell the user which message went unanswered.',
      falsifying_control: 'Look up the runner rule that ends such a trial: if one exists, this is by design.',
      synthetic_disproof: `Synthetic trials that ran every turn give no finding (${CONTROL}).`,
      next_decision: 'Find the first message with no turn in one of these trials.',
    });
  }

  function resentContext(arm: BlindArm) {
    const ts = trialsOf(arm), measured = ts.filter((t) => t.usage && t.usage.cached_tokens !== null && t.usage.input_tokens > 0 && t.usage.requests >= THRESHOLDS.min_requests);
    const share = (t: BlindTrial) => 1 - t.usage!.cached_tokens! / t.usage!.input_tokens;
    const high = measured.filter((t) => share(t) >= THRESHOLDS.uncached_share);
    if (measured.length < THRESHOLDS.min_tasks || high.length / measured.length < THRESHOLDS.uncached_trial_share) return;
    propose({
      job: 'carry-context-between-requests-without-paying-for-it-again', mechanism: 'context-resent-outside-the-cache', boundary: `${arm.model}|${arm.harness}`,
      channel: 'record', eligible: ts.length, measured: measured.length, basis: measuresOf(measured, 'cache'),
      expected: 'After the first request of a trial, most of the context is read from the provider cache.',
      observed: `In ${high.length} of ${measured.length} trials with at least ${THRESHOLDS.min_requests} requests, ${arm.harness} on ${arm.model} sent at least ${pct(THRESHOLDS.uncached_share, 1)} of its input tokens uncached (median ${pct(median(measured.map(share)), 1)}).`,
      alternatives: ['The model route may not offer or report caching.', 'New tool results may make up most of the input.'],
      proposed_change: 'Keep the start of the prompt unchanged between requests so the provider cache applies.',
      falsifying_control: 'Send one trial through a route known to report caching: a low uncached share there means the route is the cause.',
      synthetic_disproof: `Synthetic trials with most input cached give no finding (${CONTROL}).`,
      next_decision: 'Diff the first two requests of one trial and find the first byte that changed.',
    });
  }

  function repeatedReads(arm: BlindArm) {
    const ts = trialsOf(arm), traced = ts.filter((t) => t.calls);
    const hit = traced.filter((t) => {
      const seen = new Map<string, number>();
      for (const c of t.calls!) { if (!c.read) { seen.clear(); continue; } const n = (seen.get(c.key) ?? 0) + 1; if (n >= THRESHOLDS.repeated_read) return true; seen.set(c.key, n); }
      return false;
    });
    if (hit.length < THRESHOLDS.min_hidden) return;
    propose({
      job: 'use-an-answer-already-read', mechanism: 'identical-read-repeated-with-no-write-between', boundary: `${arm.model}|${arm.harness}`,
      channel: 'trace', eligible: ts.length, measured: traced.length, basis: measuresOf(traced, 'calls'),
      expected: 'One read of an unchanged page is enough for a trial.',
      observed: `${hit.length} of ${traced.length} trials of ${arm.harness} on ${arm.model} with a tool-call log made the same read at least ${THRESHOLDS.repeated_read} times with no write in between.`,
      alternatives: ['The answer may have been cut or stored in a file before it reached the model.', 'Compaction may have dropped it.'],
      proposed_change: 'When an identical read comes again, return the earlier answer with a note that it is unchanged.',
      falsifying_control: 'Check the model request after the first read: if the answer is not in it, the fault is delivery and this change would hide it.',
      synthetic_disproof: `Synthetic logs with a write between equal reads give no finding (${CONTROL}).`,
      next_decision: 'Read the request that followed the first of the repeated reads in one trial.',
    });
  }

  const measured = run.trials.filter((t) => t.usage).length, traced = run.trials.filter((t) => t.calls).length;
  const flags = groupBy(run.trials.filter((t) => t.runner_code && LEAK_CODES.has(t.runner_code)), (t) => t.runner_code!);
  return {
    proposals: [...found.values()].sort((a, b) => (`${a.job}|${a.boundary}` < `${b.job}|${b.boundary}` ? -1 : 1)),
    urgent_flags: [...flags].sort(([a], [b]) => (a < b ? -1 : 1)).map(([code, ts]) => ({ code, trials: ts.length })),
    evidence_gaps: [
      ...(run.trials.length < run.planned ? [`${run.planned - run.trials.length} of ${run.planned} planned trials have no record: unknown, not zero`] : []),
      ...(measured < run.trials.length ? [`${run.trials.length - measured} of ${run.trials.length} recorded trials have no usage measurement: unknown, not zero`] : []),
      ...(traced < run.trials.length ? [`${run.trials.length - traced} of ${run.trials.length} recorded trials have no tool-call log beside the results: repeated reads there are unknown`] : []),
      'whether a retrieved answer reached the next model request was not observed',
    ],
    channels: { record: { measured, complete: measured === run.trials.length && measured > 0 }, trace: { measured: traced, complete: traced === run.trials.length && traced > 0 } },
    seen: measuresOf(run.trials, 'usage', 'cache', 'turns', 'calls'),
    arms: arms.map((a) => ({ arm: a.id, eligible: trialsOf(a).length, measured: trialsOf(a).filter((t) => t.usage).length, traced: trialsOf(a).filter((t) => t.calls).length })),
  };
}

/** Runner codes that mean a key was found in a trial's files. The flag carries the code and a count, nothing else. */
const LEAK_CODES: ReadonlySet<string> = new Set(['HE-CURSOR-003', 'HE-INSTALL-005']);
