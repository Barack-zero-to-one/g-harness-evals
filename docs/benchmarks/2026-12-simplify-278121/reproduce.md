# Reproduce and inspect: 2026-12-simplify-278121

The [report](report.md) stays as published; the receipts and raw trial archive behind it are linked here.

## Rebuild the numbers (no keys needed)

From the repository root, `bun run verify --run 2026-12-simplify-278121` rebuilds [results/analysis.json](results/analysis.json) keylessly from [results/trials.jsonl](results/trials.jsonl) and [results/calibration-receipt.json](results/calibration-receipt.json) and checks every reported value:

```sh
bun scripts/simplify-278121-analyze.ts --check
bun scripts/simplify-278121-analyze.ts \
  --trials docs/benchmarks/2026-12-simplify-278121/results/trials.jsonl \
  --calibration docs/benchmarks/2026-12-simplify-278121/results/calibration-receipt.json \
  --prereg-commit a9fcf607f7cd4628b2c30ceb06a214f928684d16 \
  --out /tmp/simplify-278121-analysis.json
```

Keyless benchmark self-verification (71 checks covering all 30 tasks, all 8 planted mutations `M1`-`M8`, and stdlib-only reconciler portability) runs with zero API keys:

```sh
bun scripts/simplify-278121/selftest.ts
python3 scripts/simplify-278121/reconcile.py --check-portability
bun test ./tests/simplify-278121.test.ts ./tests/simplify-278121-analyze.test.ts
```

## Rerun the counted trials

The 810 counted trials ran on 6 ephemeral `standard-4` Ubicloud VMs pinned to commit `a9fcf607f7cd4628b2c30ceb06a214f928684d16` inside immutable Docker sandbox image `oven/bun:1.3@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4`, using `scripts/simplify-278121/runner.ts --counted` with `--calibration-receipt`, sequential `--attempts 1` followed by the operational interim check and a >= 310 s Anthropic cooldown, then `--attempts 2,3`. Rerunning requires live provider API keys and incurs real API charges (see [report.md](report.md) for deployment and all-in cost per solved task).

<!-- data-archive:start (generated from docs/archive/index.json by scripts/archive/raw.ts link) -->
## Data archive

- **Raw trial data (private):** [simplify-278121-2026-12.manifest.json](https://github.com/garrytan/harness-evals/releases/download/raw-simplify-278121-2026-12/simplify-278121-2026-12.manifest.json), sha256 `e6e070442f2f9e71c9335d85c6cc06d92ffe7167f1c0057504602d66f713e924`. 828 files, 2.5 MB compressed in 1 part, covering all 810 counted trials across 30 clean-room tasks, 3 repetitions, 3 setups, and 3 models (Claude Opus 5.5, Gemini 4 Neon, Particle-1), all 810 immutable trial transcripts, 3-way billing ledgers and proxy usage logs, the operational Attempt-1 interim gate receipt, the 102-output 3-family blind-judge calibration panel and ledgers, keyless selftest, and live API preflight pinned to a9fcf607f7cd. Keys, tokens, sealed material and personal data were stripped before upload; the manifest lists what was removed. Private because raw transcripts and proxy captures carry full provider responses and billing ledgers, which are kept private rather than committed to the public repository.
- Format and how to check a download: [raw-archive.md](../../raw-archive.md).

<!-- data-archive:end -->
