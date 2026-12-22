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
| `bun runner/discovery/worker.ts consumer off` | The rollback switch: events are still kept, nothing is analysed. With a project drive mounted it covers every machine on that drive and the nightly job; without one, this machine only. `consumer on` resumes. |
| `bun scripts/discovery/reconcile-nightly.ts` | Queue every finished run this machine's own state has no analysis of; list incomplete, changed and unreadable ones. |
| `bun scripts/discovery/weekly-synthesis.ts --out <file>` | Atomically export the findings the common audience may read, for the weekly comparison across suites (refuses symlinks and paths inside the checkout). |
| `bun scripts/discovery/maintain.ts [--shared <dir>] [--dry-run]` | The nightly job: read and analyse every finished run, and write one private export per ISO week. `--dry-run` writes nothing. |
| `bun scripts/corrections/notify-discovery.ts --results <dir> --kind correction` | Report a correction; `invalidation` (with `--reason`) withdraws a run; `retrospective` reads a past one. |

## What lasts, and where

Each machine keeps its own database on local disk, for `status`, `show` and the analysis that follows a run. Nothing on the project drive is a copy of it, and a new machine does not need one: the results, the change records and the night files are enough to work everything out again. The shared folder is `<project drive>/discovery/`:

| Path | What it holds |
|---|---|
| `changes/` | One small record per withdrawal or correction, under a name of its own, never rewritten. `changes/undone/` holds the ones a person took back. |
| `nights/` | One file per nightly job, which no other job writes. It lists every run that counted with its outcome and whether its grade files stayed the same, what was left out and why, what is missing, and the export. A file is about 1 MB. None is ever deleted. |
| `exports/weekly/` | `latest.json` and one file per ISO week, copied from the newest night that has an export. The current week's file follows each night; earlier weeks are never written again. |

## The nightly job

In ordinary use it keeps four promises:

- A withdrawn or outdated result is in no export from the first night after its record.
- A valid result that is lost is reported.
- Nothing private leaves the discovery folder.
- No result, record or night file is lost through the job.

When two jobs overlap, or a file changes at an unlucky moment, one night's export may be late or incomplete. That is accepted when the job reports it or the next night corrects it.

It starts from nothing each night. The results folders and the change records alone decide what counts:

1. A record is about a folder when both name the same run, or when they share a trial. So it also covers copies, shards and a merged run that holds one of its trials.
2. The newest record about a folder decides. **Withdrawn:** the folder does not count. **Corrected:** it counts only if it holds exactly the results the record names. With no record, it counts.
3. A correction that names the same results as the withdrawal before it changed nothing, so the withdrawal stands.
4. Of the folders left, one whose trials are all in another is a copy or a shard and is not counted twice.

A copy without its tool-call logs is taken for the same results. If trials in a folder that was left out count nowhere else and no record names them, the job says so: correct or withdraw that folder too. Only the corrections commands write records. A run that is resumed or run again after its correction or withdrawal leaves none, so it does not count until you report a correction for its new results.

Each night file lists the records it saw. One that is gone the next night is treated like one that cannot be read, also when the whole folder is gone: it may be a withdrawal. To take back a withdrawal made by mistake, move its record to `changes/undone/`. To go on without a record that is lost for good, put any file with its name there.

The night file also lists:

- **awaiting:** corrections whose results are in no folder the job reads. After 7 days that is a problem. Missing tool-call logs alone are listed and are no problem.
- **missing:** runs that counted last night and have trials or tool-call logs on disk nowhere tonight, with the reason if it is known. What is missing supports nothing in a new export. It is named every night until it is back, the run is withdrawn, or a new correction names what is there now. Last night's list is used for nothing else.

No new export is written while a change record is unreadable or gone, a run waits for analysis, or results or tool-call logs changed under the job. The last export stays, without any finding that rests on a run a record has since withdrawn or replaced. While a record is unreadable or gone, findings only leave it. The switch is read when the job starts and right before it exports; while analysis is off, no export is touched.

Two jobs may overlap. The one that started later decides, whichever ends last. On a synced drive a job may not see the other's file yet; the next night puts that right.

Limits. If the whole discovery folder is lost, no night file is left to say which records there were. A correction that removed trials covers an old copy of them only if the machine that made it had seen them. A `version` in an export counts within one night only. Two machines that write records about one run in the same millisecond are ordered by file name. A withdrawal or correction made with no project drive mounted, or with `HARNESS_DISCOVERY_DIR` set, stays on that machine, and the command says so.

The job exits 1 and lists `problems` when it needs a person. A file that still says "the job started and has not finished" is a job that was cut short. `scripts/canary/run.sh` calls it at the end of a nightly run that held the lock and was given a drive directory. Counted nightly runs use a pinned checkout, so the call starts only when that pin moves to a commit that has it. The results it reads are those on `main` at that moment, unpacked beside the run's work folder and removed afterwards. If they cannot be fetched, the night file says so and no export is written.

## Settings

| Variable | Meaning |
|---|---|
| `HARNESS_DISCOVERY` | `on` (the default), `enqueue-only` or `off`. The test suite sets `off`. |
| `HARNESS_DISCOVERY_DIR` | The live private state directory, on local disk; default `$XDG_STATE_HOME` or `~/.local/state/harness-evals/discovery`. Paths inside the checkout, on a synced drive (`~/.capy/drive`) or through a symlink are refused, and the default is refused in ephemeral scratch. With it set, no change record is written to the project drive. |
| `HARNESS_DISCOVERY_SKILL` | Path of the canonical `SKILL.md`; default the copy on a mounted drive. Without the pinned bytes a job waits, listed under gaps. |
| `HARNESS_DISCOVERY_POLICY` | Producers and audiences per scope; default `policy.json` here. An unreadable policy stops every claim, commit, delivery and read. |
