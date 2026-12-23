# Reproduce and inspect: 2026-12-frontier-job-fit

## Offline, $0, no keys

```sh
bun install --frozen-lockfile
bun run verify --run 2026-12-frontier-job-fit
```

It rebuilds [reading.json](results/reading.json), [reading.md](results/reading.md), [advice.txt](results/advice.txt) and [tables.md](results/tables.md). `tables.ts` stops if a run's cost differs from the sum of its usage lines. It does not run a model or grade a run again.

| File in `results/` | What it holds |
|---|---|
| `blocks.json` | the study's own record: each block and run with its result, cost, tokens and time |
| `trials.jsonl` | one row per run: every check with its evidence for the assistant runs, the overall grade only for the software runs |
| `usage.jsonl` | one line per model request, from the providers' usage figures |
| `blind-answers.json`, `blind-key.json` | the blind reading, and which run each random name was |

`advice.txt` lists the blocks the study's record left out or did not run. `fj-04` finished, so it is not in that list. We left it out afterwards, and `tables.md` shows it apart.

The small check of each provider's key before a block has no usage line. It is in a block's total and in no run's cost.

## Live, paid

The run used commit `3310b3a8f8b4e89c4eebbad84f432eb529409795`. **That commit has the broken `fj-04`.** The task was repaired afterwards, so a new run on a later commit is a new study, not a repeat of this one.

It needs a clean Linux machine with Docker and nftables, and `OPENAI_API_KEY`, `GEMINI_API_KEY` and `ANTHROPIC_API_KEY`.

```sh
git checkout 3310b3a8f8b4e89c4eebbad84f432eb529409795
bash scripts/ubicloud/bootstrap.sh
export PATH="$HOME/.bun/bin:$PATH"
bun install --frozen-lockfile
bun scripts/frontier-job-fit/run.ts --create --out ~/study --commit 3310b3a8f8b4e89c4eebbad84f432eb529409795
bun scripts/frontier-job-fit/run.ts --out ~/study --commit 3310b3a8f8b4e89c4eebbad84f432eb529409795   # once per block
```

One run on a working task cost $0.12 to $0.55, calculated from list prices, not billed. A block of three took 4 to 7 minutes.

<!-- data-archive:start (generated from docs/archive/index.json by scripts/archive/raw.ts link) -->
## Data archive

- **Raw trial data (private):** [frontier-job-fit-2026-12.manifest.json](https://github.com/garrytan/harness-evals/releases/download/raw-frontier-job-fit-2026-12/frontier-job-fit-2026-12.manifest.json), sha256 `27173ece83409cfc353627c4f1740c98b74bf31278d5e15b9a400c308843bf7d`. 3,180 files, 5.5 MB compressed in 1 part, covering all 18 runs in six blocks: harness session records, usage lines, spending records, grader output, finished changes, the runner's log and the check before the first start. Keys, tokens, sealed material and personal data were stripped before upload; the manifest lists what was removed. Private because raw transcripts carry the harness vendors' own system prompts and the providers' full responses, which are not ours to publish.
- Format and how to check a download: [raw-archive.md](../../raw-archive.md).

<!-- data-archive:end -->
