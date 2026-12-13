### Fixed

- New comparisons use the same scored attempts to pair tasks for cost and pass rate. Excluded attempts still count toward the task's cost. The published November shootout keeps its original calculation.
- A retry now counts spending that reached the meter before a crash but never reached a trial record. Keep `recovery.json` beside `trials.jsonl` and pass `--done` to a fresh output directory. A batch retry reuses saved answers and checks the original charge.
- Closed runs no longer accept new charges. Invalid usage keeps the reservation, and a batch answer missing usage keeps that request's own allowance.
- The runner rejects invalid attempt numbers and incomplete journal writes. It excludes confirmed host memory failures on Cursor and ignores empty Google block signals. The admission watcher gives newly pushed commits time for a verdict regardless of commit age.
