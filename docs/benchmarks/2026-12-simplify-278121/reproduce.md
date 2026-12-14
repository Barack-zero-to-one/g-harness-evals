# Reproduce and inspect: 2026-12-simplify-278121

This guide separates replication into three tiers so an external reader can (1) verify every headline figure offline at $0 without API keys, (2) inspect exact coordinates and unit-cost formulas for a live paid rerun, and (3) audit what raw evidence stays private and why. Frozen receipts under `results/` and [PREREGISTRATION.md](PREREGISTRATION.md) stay unmodified; [report.md](report.md) carries the eight-part Report Standard presentation of those frozen figures.

## Tier 1: Offline verification ($0 API, no keys needed)

All 1,047 numbers in [results/analysis.json](results/analysis.json) rebuild deterministically from committed [results/trials.jsonl](results/trials.jsonl) and [results/calibration-receipt.json](results/calibration-receipt.json) without network access or API keys.

### Committed receipt checksums (SHA-256)

| Artifact | Path | Expected SHA-256 |
|---|---|---|
| Counted trial receipts (810 trials) | `docs/benchmarks/2026-12-simplify-278121/results/trials.jsonl` | `57350d13d80c8a46ca718c12be8e27be27105d141c6e3f46d6cce27ec72a4195` |
| Blind-judge calibration receipt (102 presented, 98 decided) | `docs/benchmarks/2026-12-simplify-278121/results/calibration-receipt.json` | `9b14d3b01e4d8c6d6b1f7d972e05ad2552298932696b3654166d0f3a7dab59fd` |
| Attempt-1 operational interim gate (270 trials) | `docs/benchmarks/2026-12-simplify-278121/results/interim-gate.json` | `8b92fbd7d6d461192844c932d6a74c05307c811dee0e09c92b6a833ecf2a4f99` |
| Stage-0 smoke receipt | `docs/benchmarks/2026-12-simplify-278121/stage0-receipt.json` | `e4fa6e1095b05171a352293133f08233e2a2d1094946fc3d78ca0fd02400534d` |

### Exact offline verification commands

From the repository root (Bun `1.4.3+`, `python3`):

```sh
# 1. Verify committed SHA-256 digests
sha256sum \
  docs/benchmarks/2026-12-simplify-278121/results/trials.jsonl \
  docs/benchmarks/2026-12-simplify-278121/results/calibration-receipt.json \
  docs/benchmarks/2026-12-simplify-278121/results/interim-gate.json \
  docs/benchmarks/2026-12-simplify-278121/stage0-receipt.json

# 2. Canonical repository verifier (expected: MATCH, 2 published files rebuilt, 1,047 numbers compared, exit 0)
bun run verify --run 2026-12-simplify-278121

# 3. Direct standalone analysis check and fresh rebuild to scratch
bun scripts/simplify-278121-analyze.ts --check
bun scripts/simplify-278121-analyze.ts \
  --trials docs/benchmarks/2026-12-simplify-278121/results/trials.jsonl \
  --calibration docs/benchmarks/2026-12-simplify-278121/results/calibration-receipt.json \
  --prereg-commit a9fcf607f7cd4628b2c30ceb06a214f928684d16 \
  --out /tmp/simplify-278121-analysis.json

# 4. Keyless benchmark selftest (71 checks: 30 starters fail, 30 references pass, 8 planted mutations M1-M8 fail closed)
bun scripts/simplify-278121/selftest.ts
python3 scripts/simplify-278121/reconcile.py --check-portability
bun test ./tests/simplify-278121.test.ts ./tests/simplify-278121-analyze.test.ts
```

Expected runtime: under 15 seconds on a standard laptop or CI runner.

## Tier 2: Live rerun (paid API, pinned environment, unit-cost formulas)

### Pinned coordinates

- **Preregistration & execution commit:** `a9fcf607f7cd4628b2c30ceb06a214f928684d16` ([PREREGISTRATION.md](PREREGISTRATION.md))
- **Immutable Docker sandbox image:** `oven/bun:1.3@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4` (network disabled during trial execution)
- **Pricing table:** [runner/pricing/prices-2026-12-11.json](../../../runner/pricing/prices-2026-12-11.json)
- **Reconciler:** [scripts/simplify-278121/reconcile.py](../../../scripts/simplify-278121/reconcile.py) (Python 3 standard library only, zero LLM tokens)
- **Required environment variables (names only):** `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `PARTICLE_API_KEY`, `OPENAI_API_KEY` (for the Stratum-6 cross-family judge on Anthropic outputs); calibration panel reruns additionally require `XAI_API_KEY` and `OPENROUTER_API_KEY`.

### Unit list prices (USD per 1M tokens, `prices-2026-12-11.json`)

| Role | Provider:Model | Input | Output | Cache write | Cache read |
|---|---|---:|---:|---:|---:|
| Worker & S6 judge (Google/Particle) | `anthropic:claude-opus-5-5` | $4.00 | $20.00 | $5.00 | $0.20 |
| Worker (24,576 output-token cap) | `google:gemini-4-neon` | $3.00 | $15.00 | n/a | $0.15 |
| Worker | `particle:particle-1` | $0.25 | $1.00 | n/a | $0.03 |
| S6 judge (Anthropic outputs) | `openai:gpt-6.3-astra` | $8.00 | $40.00 | $10.00 | $0.40 |
| Calibration panel (xAI) | `xai:grok-4.7` | $2.00 | $6.00 | n/a | $0.50 |
| Calibration panel (DeepSeek via OpenRouter) | `openrouter:deepseek/deepseek-v4.1-flash-1017` | $0.30 | $1.20 | n/a | $0.006 |

Meta calibration votes used `openrouter:meta/muse-spark-open` metered directly from OpenRouter `usage.cost`. Long-prompt tiers in `prices-2026-12-11.json` apply when total prompt tokens exceed the threshold: `openai:gpt-6.3-astra` (>272,000 tokens: $16.00 input, $60.00 output, $20.00 cache write, $0.80 cache read) and `xai:grok-4.7` (>199,999 tokens: $4.00 input, $12.00 output, $1.00 cache read).

### Observed per-trial and per-solve unit costs (for budgeting a live rerun)

Compute expected API spend for a partial or full rerun as `N_trials * mean_usd_per_trial` using the observed unit rates from [results/analysis.json](results/analysis.json):

| Model | Setup | Mean deployment USD/trial | Mean judge USD/trial (S6 amortized) | Deployment USD/solve [95% CI] | All-in USD/solve [95% CI] |
|---|---|---:|---:|---|---|
| Claude Opus 5.5 | `bare` | $0.1204 | $0.0041 | $0.1372 [$0.1129, $0.1703] | $0.1419 [$0.1162, $0.1764] |
| Claude Opus 5.5 | `minimal_enhanced` | $0.1165 | $0.0038 | $0.1233 [$0.1032, $0.1513] | $0.1274 [$0.1057, $0.1569] |
| Claude Opus 5.5 | `full_orchestration` | $0.2790 | $0.0044 | $0.2886 [$0.2621, $0.3238] | $0.2932 [$0.2655, $0.3303] |
| Gemini 4 Neon | `bare` | $0.1721 | $0.0055 | $0.1912 [$0.1541, $0.2415] | $0.1973 [$0.1593, $0.2482] |
| Gemini 4 Neon | `minimal_enhanced` | $0.1629 | $0.0054 | $0.1685 [$0.1416, $0.2027] | $0.1741 [$0.1462, $0.2100] |
| Gemini 4 Neon | `full_orchestration` | $0.2379 | $0.0053 | $0.2461 [$0.2163, $0.2829] | $0.2516 [$0.2211, $0.2894] |
| Particle-1 | `bare` | $0.0097 | $0.0074 | $0.0124 [$0.0098, $0.0161] | $0.0220 [$0.0138, $0.0325] |
| Particle-1 | `minimal_enhanced` | $0.0097 | $0.0081 | $0.0110 [$0.0091, $0.0133] | $0.0202 [$0.0120, $0.0317] |
| Particle-1 | `full_orchestration` | $0.0156 | $0.0077 | $0.0190 [$0.0161, $0.0227] | $0.0283 [$0.0196, $0.0400] |

### Live rerun command sequence (conditional on a passing calibration gate receipt)

**Prerequisite:** the committed public audit (`docs/benchmarks/2026-12-simplify-278121/results/calibration-receipt.json`) records `passed: false` (`under_floor_disclosed`, 98 decided < 100 floor) and is **not** accepted as a passing runner gate. `runner.ts --counted` requires a separate passing calibration gate receipt bound to the judges, rubric, and preregistration commit (historical gate digest: `29c3ab1abba825e19606424cc58cf00f079228e69d6317bf96aa9f89963d2d6a`). Supply its absolute path in `gate` below:

```sh
# Check out the exact preregistered execution commit
git checkout a9fcf607f7cd4628b2c30ceb06a214f928684d16
bun install --frozen-lockfile

# 1. One-call live API preflight across providers
bun scripts/simplify-278121/runner.ts --preflight --out /tmp/simplify-preflight

# 2. Define a stable counted helper pinned to the immutable Docker digest and run ID
counted() {
  bun scripts/simplify-278121/runner.ts --counted --sandbox docker \
    --docker-image oven/bun:1.3@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 \
    --run-id simplify-rerun --out /tmp/simplify-rerun \
    --calibration-receipt "${gate:?Supply a valid passing runner-gate receipt}" "$@"
}

# 3. Attempt 1 (270 trials across 30 tasks x 3 setups x 3 models inside Docker)
counted --attempts 1

# 4. Inspect operational Attempt-1 interim gate (zero efficacy peeking), wait >= 310 s before
#    Anthropic Attempt 2, then resume Attempts 2 and 3 (keeping >= 310 s cooldown between Anthropic attempts)
counted --resume --attempts 2,3
```

The original counted execution ran across 6 ephemeral `standard-4` Ubicloud VMs destroyed immediately on exit. Live provider endpoints can drift over time; expect stochastic variance across repetitions even at identical pins.

## Tier 3: Private evidence (not published in this public repository)

Committed public files under `docs/benchmarks/2026-12-simplify-278121/` hold every per-trial grade, latency, token/unit-cost receipt, calibration confusion matrix, and provenance digest needed to reproduce every table and test statistic. Full provider response transcripts, raw proxy capture logs, and billing reconciliation ledgers stay in the private raw archive linked below.

<!-- data-archive:start (generated from docs/archive/index.json by scripts/archive/raw.ts link) -->
## Data archive

- **Raw trial data (private):** [simplify-278121-2026-12.manifest.json](https://github.com/garrytan/harness-evals/releases/download/raw-simplify-278121-2026-12/simplify-278121-2026-12.manifest.json), sha256 `e6e070442f2f9e71c9335d85c6cc06d92ffe7167f1c0057504602d66f713e924`. 828 files, 2.5 MB compressed in 1 part, covering all 810 counted trials across 30 clean-room tasks, 3 repetitions, 3 setups, and 3 models (Claude Opus 5.5, Gemini 4 Neon, Particle-1), all 810 immutable trial transcripts, 3-way billing ledgers and proxy usage logs, the operational Attempt-1 interim gate receipt, the 102-output 3-family blind-judge calibration panel and ledgers, keyless selftest, and live API preflight pinned to a9fcf607f7cd. Keys, tokens, sealed material and personal data were stripped before upload; the manifest lists what was removed. Private because raw transcripts and proxy captures carry full provider responses and billing ledgers, which are kept private rather than committed to the public repository.
- Format and how to check a download: [raw-archive.md](../../raw-archive.md).

<!-- data-archive:end -->
