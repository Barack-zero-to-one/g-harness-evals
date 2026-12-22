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
| `bun scripts/discovery/reconcile-nightly.ts [--drain]` | Queue every finished run that has no analysis; list incomplete, changed and unreadable ones. `--drain` finishes the queue in-process before exiting. |
| `bun scripts/discovery/weekly-synthesis.ts --out <file>` | Atomically export the findings the common audience may read, for the weekly comparison across suites (refuses symlinks and paths inside the checkout). |
| `bun scripts/discovery/maintain.ts [--snapshot <file>]` | Nightly recovery (`reconcile` and a synchronous `drain`) and one private export per ISO week. With `--snapshot` it works on a local copy of that file, saves it back and puts exports beside it. |
| `bun scripts/corrections/notify-discovery.ts --results <dir> --kind correction` | Report a correction; `invalidation` (with `--reason`) withdraws a run; `retrospective` reads a past one. |

## Where the state lasts

SQLite's lock holds between processes on one machine. A synced drive settles two machines' writes to one file by keeping one of them, so the live database never sits on a drive. Whole-file snapshots do:

- An ordinary run saves `<project drive>/discovery/machines/<id>.sqlite`, one file per machine, when it ends and again when its analysis finishes. With no project drive mounted, the state stays on that machine only.
- A withdrawal or correction also writes one small record to `<project drive>/discovery/changes/` (`changes.ts`), under a name of its own. No record is ever rewritten or deleted, so a machine that is cloned, restored or replaced takes none back.
- The nightly job keeps `<drive dir>/discovery/nightly.sqlite` and refuses to replace a copy that changed while it ran. It saves that file before it writes an export, and leaves its last result in `nightly-status.json` beside it.

Each night starts with those records. For each run the newest one decides, whatever results the machine that wrote it had:

- **Withdrawn:** the run stops counting. A later correction that changes the results ends the withdrawal; one that reports the same results again does not.
- **Corrected:** only the results the record names count. Anything else held for that run stops counting, and the run is listed under `awaiting` until the named results are where the nightly job looks. Correcting a run back to its earlier results makes them count again.

A record covers its run, and any copy or shard whose trials are all in it. It does not cover a merged run that holds more trials: withdraw or correct that one too. After a merged run is corrected, its shards stop counting. A run resumed with new trials leaves the same record as a correction, when it is resumed on the machine that first registered it.

A run that stops counting leaves the nightly state, `latest.json` and the current week's file, even on a night with no new export. Earlier weeks' files are not changed. If one record cannot be read, no new export is written, because it may be a withdrawal. While analysis is off, withdrawals wait too. A withdrawal or correction made with no project drive mounted, or with `HARNESS_DISCOVERY_DIR` set, stays on that machine, and the command says so. Other machines' own stores do not read the records; only the nightly job does.

The nightly job reads results directories for everything else, so a run whose results it cannot reach is missing from the weekly export. A run that waits while analysis is off or the skill is missing keeps waiting for as long as the nightly job finds its results on disk.

`scripts/canary/run.sh` calls the nightly job at the end of a nightly run that held the lock and was given a drive directory. Counted nightly runs use a pinned checkout, so the call starts only when that pin moves to a commit that has it.

## Settings

| Variable | Meaning |
|---|---|
| `HARNESS_DISCOVERY` | `on` (the default), `enqueue-only` or `off`. The test suite sets `off`. |
| `HARNESS_DISCOVERY_DIR` | The live private state directory, on local disk; default `$XDG_STATE_HOME` or `~/.local/state/harness-evals/discovery`. Paths inside the checkout, on a synced drive (`~/.capy/drive`) or through a symlink are refused, and the default is refused in ephemeral scratch. Setting it turns off the automatic snapshot. |
| `HARNESS_DISCOVERY_SKILL` | Path of the canonical `SKILL.md`; default the copy on a mounted drive. Without the pinned bytes a job waits, listed under gaps. |
| `HARNESS_DISCOVERY_POLICY` | Producers and audiences per scope; default `policy.json` here. An unreadable policy stops every claim, commit, delivery and read. |
