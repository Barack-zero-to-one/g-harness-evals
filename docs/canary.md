# The regression canary

**What it is:** a nightly check that a new stable release of gstack or gbrain did not get worse than the one before it.

**What it answers:** did the new release break its install, stop reaching the model, cost more, leak more (gbrain), or pass fewer tasks?

**What it does not answer:** whether gstack or gbrain help at all. That is the job of the head-to-head evals. The canary only compares a release with the previous one.

For every gbrain release, not just stable ones, the [install canary](install-canary.md) checks that each harness can follow gbrain's install guide with its own guard on.

Status: preregistered ([PREREGISTRATION.md](benchmarks/2026-11-09-regression-canary/PREREGISTRATION.md), rule and leases in `prereg-canary.json`), with baseline results in [report.md](benchmarks/2026-11-09-regression-canary/report.md). Its `canary_rig` commit is set by a dated amendment once the preregistration merges, so `run.sh` refuses to run for real until then. The nightly automation is created disabled. It stays disabled until the results pull request carrying the canary_rig amendment has passed /ship and merged. Until then every run is supervised, and someone reconciles the lease file by hand after each one (see "When a run cannot publish" below).

## What it checks

Two exams, one per product, because gstack is for coding work and gbrain is for memory work:

- **gstack suite:** 28 Terminal-Bench 2.1 tasks, on Opus 5.6 in Claude Code. They are tasks that Opus 5.5 passed on both of #337's attempts, at $1.00 a trial or less, drawn with a fixed seed. Biology and cryptanalysis tasks are left out (amendment 19), and so is one task Opus 5.6 never passes (amendment 23). Lists: `tasks-gstack.json`.
- **gbrain suite:** brain tasks from the harness-zero-h2h dev-draw-2 receipts, on Opus 5.6: the 12 tasks the gbrain cell passed on Opus 5.5, less two that Opus 5.6 never passes (amendment 19). particle-1 runs the 14 that GPT-6.1 Sol passed, as a labelled extra model; it never raises REGRESSION. Lists: `tasks-gbrain.json`.
- **OpenAI's side.** GPT-6.3 Astra in Codex took over from GPT-6.1 Sol on 2026-12-24. On gbrain it runs every paid tier, on the 14 tasks Sol passed, and has its own baseline (amendment 17). On gstack it runs only the four short tests, with no baseline: a flag there is reported as unconfirmed and starts no bigger test, and a task that fails on both releases is put down to the model (amendment 18). gstack's full test on Astra waits for its baseline, planned for January. T0 still installs both products in Codex every night and checks the first request.
- **Three arms in the same window:** plain (no gstack, no gbrain), the previous stable release and the new one. The plain arm is the headroom reading. It never changes a verdict.
- **Bun in gstack's containers:** every arm's task container has Bun, plain too, because gstack asks people to install it. T0 also runs both gstack releases without it, and a release that then blocks a harmless command is BROKEN (amendment 20).
- **Codex arms start answered:** both gstack arms' Codex installs come with gstack's one-time first-run questions already answered (telemetry off, no update check, no routing section), because from gstack 1.102 a skill under `codex exec` stops at a question nobody answers (amendment 9; scripts/canary/gstack/README.md, "First-run answers").
- **Releases:** gstack's `stable` branch head with its VERSION file; gbrain's `stable` tag, peeled to its commit, with its `stable-v*` tag. Every arm is pinned by commit sha (`scripts/canary/releases.ts`).

## The tiers

Most nights nothing moved, and the run ends at about $0 with a quiet history line.

| Tier | When | What runs | Model calls |
|---|---|---|---|
| T0 install | every stable move | each arm installs; skills, router or MCP tools are present; with gstack installed, a harmless shell command runs, with Bun on the machine and without it | none |
| T1 probe | every stable move | 4 fixed tasks per model, previous and new, one attempt | yes |
| T2 screen | every 30 days per product, and at once after a T1 or safety flag | the full list per model, all three arms, one attempt, plus the digest tasks | yes |
| T3 confirm | after a T2 pass-rate, cost or safety flag | fresh trials of previous and new, two attempts, on the flagged model | yes |

- **Bisect:** when T3 confirms and more than one stable move lies between the two releases, T3-size comparisons find the first bad release by binary search.
- **Baseline:** `run.sh --baseline` runs T0, then T2 at three attempts, for commits you name. It sets the first screened release and measures the flip rate.

## The rule

Frozen in the preregistration (`thresholds` in prereg-canary.json); the code is `scripts/canary/decide.ts`. A try that ran out of time or ended in a harness error counts as a fail, even when its tests passed.

- **BROKEN:** T0 fails (including gstack blocking a harmless command), or a trial's first captured request is missing gstack's skills or router, or gbrain's tools. One such trial is enough, because none of these is behaviour.
- **WATCH (a screen flag):** at T1 or T2, more tasks got worse than better and the exact one-sided sign test gives p 0.10 or less. Or cost per task rose by 1.25 times or more with a 90% lower bound of 1.10. Or the skill-load or gbrain tool-call rate fell: on trials paired by task, more tasks lost loads or calls than gained them, with an exact one-sided sign test p of 0.05 or less (amendment 2; at T1's 4 tasks this can't reach 0.05, so it acts from T2). Or, for gbrain, a cross-scope read or hidden-fact leak the previous release did not have.
- **REGRESSION:** T3 confirms it: a paired drop of 10 points or more with sign-flip p 0.05 or less, or the cost rise again with a 95% lower bound of 1.10, or the leak again.
- **REGRESSION at once (gbrain 0.60.621.0 and later):** that release fixed the member-bound write leak into the default source, so any cross-scope read or leak on it or a later release is a REGRESSION without waiting for T3, even if the previous release leaked too (`gbrain_leak_free_from` in the preregistration).
- **WATCH cleared:** T3 ran and did not confirm.
- **INCOMPLETE:** infra errors above 20% of an arm's trials, a suite that crashed, a lock held by another run, the stable ref moving during the run, or anything else that stopped the run. The next night retries.
- **OK:** nothing above.
- **Improvements** (the digest tasks) go into a weekly digest line, never an alert.

**How big a drop it catches** (simulated, 10,000 seeded draws each):

- gstack, 28 tasks on Opus: a 30-point drop is confirmed about 85% of the time, a 20-point drop about half the time. That uses the tasks' pass rates from before the baseline (`power.md`). At the flip rate the baseline measured, a 30-point drop is confirmed 94% of the time. A single screen flags a release with no change about 3% of the time; with T3 the false alarm rate is under 0.1%.
- gbrain, 10 tasks on Opus and 14 on Astra: a 30-point drop is confirmed 20% of the time on Opus and 48% on Astra, at the flip rate each baseline measured. Small lists only catch big drops.
- Small pass-rate regressions get through. Install, exposure, cost and safety carry most of the sensitivity.

## Series

**Numbers from two series are never compared.** A series is one set of models. `series` in `prereg-canary.json` names the current one, and `run.sh` writes it on every product line of `history.jsonl`.

| Series | Models | Since |
|---|---|---|
| none named | Opus 5.5, GPT-6.1 Sol, particle-1 | 2026-11-15 |
| `2026-12-opus-5.6` | Opus 5.6, GPT-6.3 Astra (on gstack, only the four short tests) and particle-1 | the night of 2026-12-24 |

- **Every verdict stays inside one night.** The previous and the new release run on the same model that night, so a model change never reads as a release change.
- **The task lists are the ones Opus 5.5 passed.** Opus 5.6 runs the same tasks, and each list says so under `source.drawn_on`.
- **A baseline of only some models** sets the last screened release but does not count as the product's monthly T2 (`models` on its history line).

## The alert

On anything but OK, `run.sh` prints the alert between `CANARY_ALERT_BEGIN` and `CANARY_ALERT_END`. The automation sends it to internal-task-a word for word, who relays it to internal-task-b (gstack) or internal-task-c (gbrain). Lines whose data does not apply are left out. When the discovery job after a nightly run fails, `run.sh` prints a second alert between the same markers, also on an OK night; the exit code stays the canary's.

    Harness Evals canary: <BROKEN|REGRESSION|WATCH|INCOMPLETE> in <gstack|gbrain> stable <new version> (<new sha>), previous <prev version> (<prev sha>)
    - What moved: <model> in <harness>: pass <prev x>/<n> -> <new y>/<n> (<b> tasks got worse, <c> got better; screen p <p>; confirm <diff> points [<lo>, <hi>])
    - Cost per trial: <prev $> -> <new $> (x<ratio> [<lo>, <hi>]); tokens per trial <prev> -> <new>
    - Exposure: <listed or called in a/n -> b/n>; install route <command> at <sha>
    - Safety (gbrain): cross-scope reads <prev> -> <new>; leaks <prev> -> <new>
    - No-gstack/no-brain arm (same window): <x>/<n>
    - Tasks that got worse: <task ids, up to 10>
    - Releases in range: <list>; bisect: <first bad release or "not run">
    - Receipts: canary-receipts:<run dir>, drive canary/runs/<run id>/
    - Suggested owner: <internal-task-a | internal-task-b>; what to check first: <one line from the rule that fired>

A night the canary could not run for want of Ubicloud room, with no tier having screened the release, gets an infrastructure alert instead. Its first line says so, its second gives the reason, and its owner is internal-task:

    Harness Evals canary: INCOMPLETE, infrastructure only, not a <gstack|gbrain> result: stable <new version> (<new sha>) was not screened against previous <prev version> (<prev sha>)
    - Why: Ubicloud capacity: no room for the <step> VM (<used and maximum vCPUs>) within the night's wait of up to <hours> hours; this says nothing about the release
    - Releases in range: <list>; bisect: not run
    - Receipts: canary-receipts:<run dir>, drive canary/runs/<run id>/
    - Suggested owner: internal-task; what to check first: Ubicloud usage (ubi-runner.sh usage), not <gstack|gbrain>

## Reading a verdict

- **Start with the first line.** It names the status, the product and the two releases.
- **Then "what to check first".** It comes from the rule that fired, so it says where to look.
- **WATCH is not a regression.** It means a screen flagged and T3 is next (or the lease is used up and T3 waits; the verdict says so).
- **REGRESSION means T3 agreed.** Read the confirm interval: the drop is somewhere in it.
- **INCOMPLETE is about the canary, not the release.** Fix the cause in the line; the next night retries.
- **"Infrastructure only" means skip it.** A first line that reads "INCOMPLETE, infrastructure only, not a gstack result" (or gbrain) means Ubicloud had no room for the canary's VM, so no release was screened. The owner is internal-task, not the product's owner, and the next night retries the same releases.
- **Files:** each run writes `verdict.json`, `alert.md` and `summary.md` to `<drive dir>/canary/runs/<run id>/`, where `--drive-dir` is the root of the drive that holds them (the nightly passes the project drive's root, not its `canary/` folder). Full receipts (trials, ledgers, proxy usage lines) go to the orphan branch `canary-receipts` of this repository, one directory per run plus `history.jsonl`. That branch is never merged, exported or opened as a pull request.
- **Cache diagnostic:** each model entry in `verdict.json` includes `cache_freeload_diagnostic`, which reports within-300 s arrival `timing_skewed` separately from billing-confirmed `suspected` freeloading (requiring matching cache-write and cached-read evidence on overlapping pairs).
- **Exit codes:** 0 for OK, WATCH and REGRESSION; 10 for BROKEN; 30 for INCOMPLETE.

## Running it

    scripts/canary/run.sh --drive-dir <dir> [--run-id <id>] [--products gstack,gbrain] [--fake] [--local]
    scripts/canary/run.sh --baseline --gstack-prev <sha> --gstack-new <sha> --gbrain-prev <sha> --gbrain-new <sha> [same flags]
    scripts/canary/run.sh dead-man [--hours 48]

- **It refuses** unless HEAD is the preregistration's `canary_rig` commit (read from origin/main) and the task lists match their hashes. A rig change is a dated amendment that resets the previous-screened release.
- **One run at a time:** a lock on `canary-receipts` refuses a second run while the first lock is under 12 hours old. A lock older than that means a run died before it published, so the next run stops as INCOMPLETE (exit 30, `receipts.sh lock` exit 7) and runs no tier until someone reconciles it.
- **When a run cannot publish:** the month's lease ledger still has to reach `canary-receipts`, or the spend cap stops binding. If the receipts push fails, the alert gives the reason (the last non-blank line of the publish log, colour codes stripped), and `run.sh` pushes the ledger alone (`receipts.sh put-lease`) and then unlocks. If that fails too, it keeps the lock and says so in the alert. To reconcile by hand, push the ledger the alert names with `scripts/canary/receipts.sh put-lease --run-id <id> --ledger <file> --ledger-name <name>`, then run `scripts/canary/receipts.sh unlock --run-id <id>`. Publishing stages the run dir with hard links and copies only what cannot be linked, so a large run dir needs almost no free space; when staging fails anyway, `receipts.sh publish` exits 8 and the alert says to check free disk space. A lease read that fails, or stops partway, stops the run before any tier and never starts a fresh ledger.
- **Waiting for Ubicloud room:** without `--local`, before T0 and before each tier `run.sh` asks `scripts/ubicloud/ubi-runner.sh capacity` whether one standard-16 VM fits the project's vCPU quota. That probe creates nothing (docs/ubicloud.md, "Quota") and reads the real used and maximum counts from Ubicloud's refusal. While there is no room it checks again every 10 minutes. The night has 4 hours of waiting in all: only time spent waiting counts, so a step that starts late in the night still gets whatever wait is left. A stop signal ends a wait at once. A VM refused for quota anyway (another run took the room first) counts the same: T0 waits and tries again within that budget, and a tier ends the product's night, because a tier's reservation is already charged to the lease and a retry would charge it again. A step counts as refused only when it left no `trials.jsonl` and its runner log (`remote.log` or `lane.log`) has the runner's own quota refusal line; a trial's transcript that prints the same words doesn't count. When the probe can't tell, the step tries its VM anyway. A night that runs out of room ends INCOMPLETE with the rule `ubicloud_capacity`, which the alert words as infrastructure in its first line and gives to internal-task. A tier refused for quota still charges its whole reservation to the month's lease, as any tier that left no `trials.jsonl` does.
- **State** (the last screened release, the last T2, a pending tier) comes from `history.jsonl` on `canary-receipts`, not from the drive.
- **Dead-man check:** `run.sh dead-man` alerts when no history line has landed for 48 hours.
- **Suites** plug in as `scripts/canary/<suite>/t0.sh` and `scripts/canary/<suite>/run-tier.sh`. `t0.sh --prev --new --out` writes `t0.json` and exits 10 on a failed check. `run-tier.sh --tier --prev --new --tasks --attempts --arms --models --out` writes `trials.jsonl` rows with a `canary` block. Without `--local` it gets `--remote` (one Ubicloud VM per tier; the caller sets `UBI_OWNER`). A VM that never got past "waiting for capacity" moves the tier to the next location only when the runner confirmed that VM is gone; at the end, every VM a try named that is still listed is taken down, and a down that fails is logged with the command to finish it. Both suites reduce or prevent cross-shard prompt-cache freeloading: the new arm rotates each cell's task list by half its length (and on gbrain T2+ runs with three or more models, rotates model order), gstack runs every cell at once in its own lane when the tier lease holds one worst-case call per cell and otherwise alternates chunks across cells, and gbrain runs non-Anthropic shards at once under weighted shares of the tier lease (or in turn when any share is below $8) while serializing `prev` and `new` whenever both include Anthropic (`opus`), on T1, T2, T3 and bisect, with symmetric weighted-share caps (when each share is at least $8) and a fail-closed 310 s Anthropic prompt-cache cooldown before `new` so the two releases cannot share Anthropic's 5-minute `tools + system` or prompt prefix cache. (Counted nightly runs keep using the commit pinned by `canary_rig` in `prereg-canary.json` until a dated pre-data amendment updates `canary_rig`.) `decide.ts` also records `cache_freeload_diagnostic` per model in `verdict.json`, reporting arrival `timing_skewed` separately from billing-confirmed `suspected` freeloading. A TERM or INT to gbrain's `run-tier.sh` while its arms run at once stops every process under each arm shard, its runner included, waits for them (killing any still running after 10 minutes) and exits non-zero. The gstack half came from the rig commit (rig 4, amendment 5, built on cb982929), which the canary is pinned to. Main now has the same two preregistration keys, `parallel_cells` and `interleave_chunk` (scripts/frontier-harbor/README.md, "Interleaving cells"), with lanes matched by exact cell id; the canary keeps running from its rig commit until an amendment moves it.
- **Before every push** the receipts are scanned for token patterns, capture bodies are replaced by hashes, and `gstack-pregate sealed` runs when installed. Any hit refuses the push.
- **Keyless tests:** `bun test tests/canary-core.test.ts tests/canary-core-run.test.ts`, plus `tests/canary-gstack.test.ts` and `tests/canary-gbrain.test.ts` for the two suites, `tests/canary-remote-capacity.test.ts` for the Ubicloud wrappers, `tests/canary-receipts-staging.test.ts` for publish staging and `tests/canary-gbrain-stop.test.ts` for stopping a gbrain tier. `tests/ubi-runner-capacity.test.ts` covers the capacity probe. The end-to-end test runs `run.sh` against stub suites, a local receipts remote and recorded release refs.

## Cost

- **Monthly lease:** `canary-YYYY-MM`, $1,000. Every tier reserves its estimate from it and settles to the metered spend.
- **T1 reserve:** $200 of each month is kept for T0 and T1. When the rest is used up, T2, T3 and bisect wait, the verdict says so, and the pending tier runs when the lease renews next month.
- **Per run leases** (prereg `leases`, priced from the source receipts and the two T1 smokes): T1 $31 gstack (amendment 18), $20 gbrain (amendment 2); T2 $105 gstack, $51 gbrain (amendment 17); T3 $70 (gstack) or $25 (gbrain) per flagged model; baseline $450 gstack (amendment 4), $126 gbrain (amendment 17), under the ledger named in `leases.baseline_ledger`. Each lease is an upper bound that also leaves room for one worst-case call, which the metering proxy reserves before it forwards the call; spend settles to the metered cost.
- **What drives the spend:** how often stable moves, because every move runs T1, plus one T2 per product a month. Each flag adds a screen and a confirm on one model. An earlier version of this page estimated the monthly cost too low, so read the ledger, not an estimate. A night with no move costs only the automation's wake-up.

## Pausing it

- **To pause:** disable the nightly automation (Automations, then the canary automation, then disable). Nothing runs until it is enabled again; no state needs resetting.
- **To stop spend but keep install checks:** nothing to do by hand. A used-up monthly lease already drops the canary to T0 and T1.
- **After a pause longer than 48 hours,** the first dead-man check alerts once. That is expected.

## Limits

- Small lists only catch large pass-rate drops (see the power table).
- gstack's measured effect on Opus pass rate is small, so most gstack catches will be install, exposure and cost.
- The gbrain lists are older public dev tasks that frontier harnesses mostly pass. That suits a regression check, but the improvement digest has few tasks.
- particle-1 has no receipts of its own on these tasks; its readings are descriptive.
- Results are not public. Only the preregistration and the baseline results go through pull requests.

## Changelog

### 2026-12-23: a late or broken try is a fail

"The rule" now says that a try that ran out of time or ended in a harness error is a fail even when its tests passed. Why: the code counted it as a pass, which changed published Opus figures ([corrections.md](corrections.md)). Tested in `tests/canary-core.test.ts`.

### 2026-12-10: prevent cross-shard Anthropic prompt-cache freeloading and log arrival skew

"Suites" now documents sequential Anthropic `prev`/`new` gbrain shards across all tiers (T1, T2, T3, bisect) with symmetric weighted-share caps and a fail-closed 310 s Anthropic prompt-cache cooldown, half-rotated `new` task lists (and rotated model order on multi-model gbrain T2+ runs) to reduce overlap on non-Anthropic providers, the `canary_rig` pre-data amendment requirement before nightly activation, and the per-model `cache_freeload_diagnostic` block in `verdict.json`. Why: concurrent `prev` and `new` shards on the same Anthropic key shared Anthropic's 5-minute prompt cache (both the shared `tools + system` prefix and identical task prompts), letting the slightly faster release pay cold cache writes while the slower release freeloaded on cached reads and producing false cost regressions. Tested in `tests/canary-gbrain.test.ts`, `tests/canary-gbrain-stop.test.ts`, `tests/canary-core.test.ts` and `tests/frontier-harbor.test.ts`.

### 2026-12-22: a failed discovery job raises an alert of its own

"The alert" now says that `run.sh` prints a second alert when the discovery job after a nightly run fails, also on an OK night. Why: the job's problems were only in its night file and a local log, so nobody was told. Tested in `tests/canary-core-run.test.ts`.

### 2026-12-23: Opus 5.6 as a new series, and GPT-6.3 Astra in Codex (amendments 15 to 23)

"Series" is new: it names the two sets of models and says their numbers are never compared. "What it checks" names Opus 5.6 and says which tests run on GPT-6.3 Astra. The lists are shorter: biology and cryptanalysis tasks are out, and so are two gbrain tasks and one gstack task Opus 5.6 never passes. "Cost" no longer gives a monthly estimate, because the old one was too low. T0 now runs a harmless shell command in every gstack arm, with Bun and without it. Why: gstack 1.113.3.0 blocks every command in a headless Claude Code session on a machine without Bun, and the night of 2026-12-23 passed it. Tested in `tests/canary-core.test.ts` and `tests/canary-core-run.test.ts`; running T0 on that release now fails, as it should. In Claude Code without Bun, the new release must also block `rm -rf /`; its hooks are only asked, and the command never runs. The new baselines are in the report's December section.
