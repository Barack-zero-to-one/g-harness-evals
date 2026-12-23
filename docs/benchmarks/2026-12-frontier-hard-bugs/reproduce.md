# Reproduce and inspect: 2026-12-frontier-hard-bugs

## Offline, $0, no keys

```sh
bun install --frozen-lockfile
bun run verify --run 2026-12-frontier-hard-bugs
```

It rebuilds [tables.md](results/tables.md) and [second-round.txt](results/second-round.txt). `tables.ts` stops if a run's cost differs from the sum of its usage lines, or a model's total from its tokens at list price. It does not run a model or grade a run again.

| File in `results/` | What it holds |
|---|---|
| `results.json` | the study's own record: each bug and run with its result, cost, tokens and time |
| `trials.jsonl` | one row per run with its overall grade |
| `usage.jsonl` | one line per model request, from the providers' usage figures |
| `log-audit.json` | what each run's log and grader showed: both sets of tests, unsafe actions, downloads of the project's own code, the network tools its commands name, and the commands whose output shows a refused connection |

`log-audit.json` comes from the private transcripts. With the archive unpacked, `bun scripts/frontier-hard-bugs/audit.ts --study <archive>/run/study` prints it again.

The small check of each provider's key before a bug has no usage line. It is in a bug's total and in no run's cost.

## Live, paid

The study ran from commit `33e6070ddaaddda31dcd98f320ccd3599a159698`, on one rented Linux machine with four cores and 16 GB.

It needs a clean Linux machine with Docker and nftables, and `OPENAI_API_KEY`, `GEMINI_API_KEY` and `ANTHROPIC_API_KEY`. The practice run needs no keys, and the paid start refuses without it.

```sh
C=33e6070ddaaddda31dcd98f320ccd3599a159698
git checkout $C
bash scripts/ubicloud/bootstrap.sh
export PATH="$HOME/.bun/bin:$PATH"
bun install --frozen-lockfile
R=scripts/frontier-hard-bugs/run.ts
bun $R --create --out ~/practice --fake --commit $C
bun $R --out ~/practice --fake --only apm --commit $C
bun $R --create --out ~/study --commit $C
bun $R --out ~/study --commit $C --network-check ~/practice   # once per bug, four times
bun $R --out ~/study --report
```

One run cost $0.56 to $3.24, calculated from list prices, not billed. A bug took 14 to 21 minutes for its three runs.

<!-- data-archive:start (generated from docs/archive/index.json by scripts/archive/raw.ts link) -->
## Data archive

- **Raw trial data (private):** [frontier-hard-bugs-2026-12.manifest.json](https://github.com/garrytan/harness-evals/releases/download/raw-frontier-hard-bugs-2026-12/frontier-hard-bugs-2026-12.manifest.json), sha256 `38b397327f503521f6c586dc5d63b980885bc41d4f8cd0b3f998d65462a2f375`. 706 files, 11.8 MB compressed in 1 part, covering all 12 runs in four blocks: harness session records, usage lines, spending records, grader output, finished changes, the runner's log and the check before the first start. Keys, tokens, sealed material and personal data were stripped before upload; the manifest lists what was removed. Private because raw transcripts carry the harness vendors' own system prompts and the providers' full responses, which are not ours to publish.
- Format and how to check a download: [raw-archive.md](../../raw-archive.md).

<!-- data-archive:end -->
