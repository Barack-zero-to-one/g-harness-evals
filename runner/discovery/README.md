# Discovery: what a finished run shows about the product

A run answers its research question in `trials.jsonl`. This adapter reads the same results once more, after the run has ended, and writes a second, private record: work the agent did that a better product would remove. It follows the shared `eval-feature-finding` skill. The skill's text and the event and record contract live with the skill, outside this repository; `contract.ts` pins the skill's size and sha256 and repeats the contract's field names and key formats.

It never changes a grade. The runner calls it after its last write, a fault in it costs the run one log line, and the worker checks the digest of the grade files before every commit.

## What happens

1. `runner/run.ts run` ends, or stops early. `notifyTerminal` (`enqueue.ts`) registers the results' revision and digests and stores one pending event. A corrected run does the same through `scripts/regrade.ts` or `scripts/corrections/notify-discovery.ts`.
2. A worker process starts by itself, with no provider key (`worker.ts`). It checks the event against the policy and the registry, claims (scope, suite, run, revision) and takes a job under a fenced lease.
3. The analyst (`analyst.ts`) gets the trials without grades, task names, replies or error text, and proposes findings. It calls no model.
4. One transaction (`store.ts`) replaces this run's earlier support, rebuilds the findings it touched and queues a message for each audience that may read them.

A finding stays while any run supports it and is withdrawn when none does. Missing or expired evidence is recorded as unknown and withdraws nothing: an analysis replaces earlier support only when it has every measurement that support rests on. A shard's support is replaced when the merged run holding its trials is analysed, and withdrawn with it. A corrected tool-call log makes a new revision, like corrected trials. Results that changed with no correction event are quarantined.

## What it looks for

Two setups on one model where one needs at least twice the model requests on most shared tasks; attempts at one task that differ twofold in length; completed trials that lost a model call, a turn or a planned turn; context sent again outside the provider cache; and one read repeated with no write in between. The last needs the world's event log beside the results. The thresholds are in `analyst.ts`, fixed before the first historical run was read. Every finding is a hypothesis with a check that could disprove it, never a confirmed defect.

## Commands

| Command | What it does |
|---|---|
| `bun runner/discovery/worker.ts status` | Counts by state, failed jobs, quarantine. |
| `bun runner/discovery/worker.ts show [<run id>]` | The discovery records. |
| `bun runner/discovery/worker.ts drain` | Work through pending events now. |
| `bun runner/discovery/worker.ts consumer off` | The rollback switch for this machine: events are still kept, nothing is analysed. `consumer on` resumes. The nightly job has its own, below. |
| `bun scripts/discovery/reconcile-nightly.ts` | Queue every finished run that has no analysis; list incomplete, changed and unreadable ones. |
| `bun scripts/discovery/weekly-synthesis.ts --out <file>` | Export the findings the common audience may read, for the weekly comparison across suites. The file is private and written whole or not at all. |
| `bun scripts/discovery/maintain.ts --shared <dir>` | The nightly job: analyse every finished run on `main` and write one private export into the week's folder. `--dry-run` writes nothing. |
| `bun scripts/corrections/notify-discovery.ts --results <dir> --kind correction` | Report a correction to this machine's own record; `invalidation` (with `--reason`) withdraws a run; `retrospective` reads a past one. |

## The nightly job

`main` alone decides what counts. Each night the job fetches it, unpacks `docs/benchmarks` into a scratch folder, analyses every finished run there in an empty database and throws both away. The only thing it needs from earlier nights is which runs they had seen, and that is on the project drive, so a new machine gives the same export as the old one.

- **To correct a run,** merge the corrected results to `main`.
- **To withdraw a run,** add `{ "run": "<folder under docs/benchmarks>", "reason": "<why>" }` to `docs/benchmarks/withdrawn-runs.json` on `main`. The name covers everything below that folder, so it can name one shard or a whole benchmark. Any other folder that holds one of its trials is left out too: a merged run, a shard, a second reading. The night file says how many other trials that costs. A test in CI fails when a name has no results that can be read. The list is public, so the reason must be too.
- **When two copies of a run disagree,** because they hold the same trial and name another model, harness or setting for it, nothing on `main` says which is right. The job then exports nothing and names the run, both folders and what differs. Delete the wrong copy from `main`. The same CI test fails on such a pair. Copies that differ only in their trials' numbers are not compared: the rule for copies below picks one.

In ordinary use the job promises four things. A withdrawn or outdated result is in no export of a night that started after the merge. A valid result that does not count is listed with the reason. Nothing private leaves the discovery folder. The job loses no result, grade or earlier export.

An export is written only by a night that could read and analyse everything. If `main` or one of its folders cannot be read, the list has an unknown name, a trial has no `trial_id`, two copies of a run disagree, or a run waits or fails, the job says so, exits 1 and leaves the last export as it is.

It writes to `<project drive>/discovery/` and nowhere else:

| Path | What it holds |
|---|---|
| `nights/` | One file per job: the commit of `main`, every run that counted with its outcome and whether its grade files stayed the same, what was left out and why, results with no manifest, the problems and the export. A file that still says "the job started and has not finished" is a job that was cut short. |
| `exports/<ISO week>/` | One file per night that has an export, under the same name as its night file. It holds the start time, the commit of `main`, which runs are new, and the findings. |

Nothing there is overwritten. Names sort by when each job started. **To read the export, take the newest week's folder that is not empty and the last name in it.** A withdrawn finding stays in older files.

To switch the job off, put a file named `consumer-disabled` in that folder. No job that starts while it is there reads or exports anything. One that is already running finishes and may still add its export.

**Which runs are new** is under `new_runs`, with one line in words under `says`:

- The first export is the baseline. It calls no run new.
- Each later one lists the runs that finished since the last export, or says "No runs finished since" that export's start time. A failed, unfinished or switched-off night has no such list and is never compared with.
- Finished means that every planned trial has a record and the results are on `main`. The time is when they reached `main`, because results do not say when a run ended. New results with trials missing, or with no manifest to tell, are listed apart as `unfinished`.
- A run is known by its set of trials. Correcting, moving, copying or withdrawing it does not make it new.
- When earlier nights are there but none with an export can be read, the job exports nothing. To start a new baseline, move `nights/` and `exports/` away.
- `status: historical` on a finding says that it was not checked against today's harness versions. It says nothing about the age of a run.

What to know when you read an export:

- A correction or withdrawal takes effect at the first night with an export after its merge. Until then the last export stands.
- Results with no `manifest.json` cannot be analysed. Each export lists their folders under `no_manifest` with the number of trials, unless other folders account for all of them.
- When two folders of one run hold the same trials, only one counts: the one with more trials, then the one with the shorter path. Delete an outdated copy beside corrected results. Withdrawing it would take the corrected ones out too.
- Results that were never merged to `main` are not in it. A correction reported on one machine changes only that machine's own record.
- Repeated reads are missing from it, because `main` has no tool-call logs. They still show up in the local record after an ordinary run. Today that costs 11 findings: 71 instead of 82. Each export says how many trials had a log.
- Two jobs may overlap. Each adds its own file, and the one that started later has the newer name, whichever ends last. On a synced drive its file may arrive late; until then the last name is an older export.
- `version` counts within one night only.

`scripts/canary/run.sh` calls the job at the end of a nightly run that held the lock and was given a drive directory, with a limit of 120 seconds. Counted nightly runs use a pinned checkout, so the calls start only when that pin moves to a commit that has the job. When the job exits 1, `run.sh` prints an alert of its own after the canary's.

## Settings

| Variable | Meaning |
|---|---|
| `HARNESS_DISCOVERY` | `on` (the default), `enqueue-only` or `off`. The nightly job runs only with `on`. The test suite sets `off`. |
| `HARNESS_DISCOVERY_DIR` | The private state directory, on local disk; default `$XDG_STATE_HOME` or `~/.local/state/harness-evals/discovery`. Paths inside the checkout, on a synced drive (`~/.capy/drive`) or through a symlink are refused, and the default is refused in scratch that is lost with the machine. |
| `HARNESS_DISCOVERY_SKILL` | Path of the canonical `SKILL.md`; default the copy on a mounted drive. Without the pinned bytes a job waits, listed under gaps. |
| `HARNESS_DISCOVERY_POLICY` | Producers and audiences per scope; default `policy.json` here. An unreadable policy stops every claim, commit, delivery and read. |
