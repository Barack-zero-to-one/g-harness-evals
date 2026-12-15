# Reproduce and inspect: 2026-12-opus-stop-gate-52

This guide separates replication into three tiers so an external reader can (1) verify every headline figure offline at $0 without API keys, (2) inspect exact pins and unit-cost formulas for a live paid rerun, and (3) audit what raw evidence stays private and why. Frozen receipts under `results/` and [PREREGISTRATION.md](PREREGISTRATION.md) stay unmodified; [report.md](report.md) carries the eight-part Report Standard presentation of those frozen figures.

## Tier 1: Offline verification ($0 API, no keys needed)

All 1,039 numbers in [results/analysis/analysis.json](results/analysis/analysis.json) and [results/analysis/analysis.md](results/analysis/analysis.md) rebuild deterministically from the committed merged receipts without network access or API keys.

### Committed receipt checksums (SHA-256)

| Artifact | Path | Expected SHA-256 |
|---|---|---|
| Frozen study plan | `docs/benchmarks/2026-12-opus-stop-gate-52/PREREGISTRATION.md` | `0cb7f04c667d49e9f8d6a3f9b3d04fb4e21b46d8aef2c833d00a571d74c0cbd8` |
| Frozen Harbor run plan | `docs/benchmarks/2026-12-opus-stop-gate-52/prereg-harbor.json` | `46df104d029c3a2501a86e60695140136058223b7b72afbedcbbaaf961947c9e` |
| Frozen task split (52 counted / 34 fresh / 29 untouched) | `docs/benchmarks/2026-12-opus-stop-gate-52/subsets.json` | `805937cc0edb153833647f294b3c3dcb1691c1d318ca5cdae8f2e5294539e918` |
| Frozen analysis specification | `docs/benchmarks/2026-12-opus-stop-gate-52/analysis-spec.json` | `2ec3db6760745dd0b9bf7962cd9c3c636f56474ccf58fbd8a7102ca05493de5e` |
| Pre-study calibration receipt | `docs/benchmarks/2026-12-opus-stop-gate-52/stage0-receipt.json` | `3566dd0123fda2bb8e6943356b9dee9279746712c18df13bd0d8e0dadf5d8e18` |
| Merged trial receipts (208 trials) | `docs/benchmarks/2026-12-opus-stop-gate-52/results/merged/trials.jsonl` | `be71657f5c991dc4dff1feb8abd8b522c3bf2e9906d8907dd489cdbfc8d78745` |
| Per-trial telemetry receipts (208 rows) | `docs/benchmarks/2026-12-opus-stop-gate-52/results/merged/telemetry.jsonl` | `9df344ad39da74f00c922817fcec83f6af26397c672cbc48554ba293140c057d` |
| Merged manifest | `docs/benchmarks/2026-12-opus-stop-gate-52/results/merged/manifest.json` | `14f35a24c92523e9b1b88ce2deb8137d6377364b80ea9b3edfb75fa54572d192` |
| Provider refusal audit (18 trials) | `docs/benchmarks/2026-12-opus-stop-gate-52/results/refusals.json` | `5558beb6b24db51742b8b8c6f2e98413b28a0dc75c648dca5e39101770fdd12c` |
| Answer-key contamination audit (208 scanned, 0 flagged) | `docs/benchmarks/2026-12-opus-stop-gate-52/results/audit.json` | `f9e91114f89037b78b1b3f8c98722f0e133f92d11293b76fc916e760b62178c3` |
| Lookup adjudication receipt (0 penalized) | `docs/benchmarks/2026-12-opus-stop-gate-52/results/lookup-fails.json` | `a9b344acbacc235f876eea907ed0068159d7059b171a288b3e39cf5cc6ab6a23` |
| Deterministic analysis output | `docs/benchmarks/2026-12-opus-stop-gate-52/results/analysis/analysis.json` | `57f27907d7b1862da6b1d47d04e245139e9470253e77feb2dcb812beed9ebadc` |

### Exact offline verification commands

From the repository root (Bun `1.4.3+`, `python3`):

```sh
# 1. Verify committed SHA-256 digests
sha256sum \
  docs/benchmarks/2026-12-opus-stop-gate-52/PREREGISTRATION.md \
  docs/benchmarks/2026-12-opus-stop-gate-52/prereg-harbor.json \
  docs/benchmarks/2026-12-opus-stop-gate-52/subsets.json \
  docs/benchmarks/2026-12-opus-stop-gate-52/analysis-spec.json \
  docs/benchmarks/2026-12-opus-stop-gate-52/stage0-receipt.json \
  docs/benchmarks/2026-12-opus-stop-gate-52/results/merged/trials.jsonl \
  docs/benchmarks/2026-12-opus-stop-gate-52/results/merged/telemetry.jsonl \
  docs/benchmarks/2026-12-opus-stop-gate-52/results/merged/manifest.json \
  docs/benchmarks/2026-12-opus-stop-gate-52/results/refusals.json \
  docs/benchmarks/2026-12-opus-stop-gate-52/results/audit.json \
  docs/benchmarks/2026-12-opus-stop-gate-52/results/lookup-fails.json \
  docs/benchmarks/2026-12-opus-stop-gate-52/results/analysis/analysis.json

# 2. Install frozen lockfile dependencies (required before verify and bun test on a fresh checkout)
bun install --frozen-lockfile

# 3. Canonical repository verifier (expected: MATCH, 2 published files rebuilt, 1,039 numbers compared, exit 0)
bun run verify --run 2026-12-opus-stop-gate-52

# 4. Analyzer unit tests, planted-bug selftest, and repository checks
#    (prereg.ts --public requires full git history rather than a shallow clone)
bun test ./tests/opus-stop-gate-52-analyze.test.ts ./tests/frontier-ideal-arms.test.ts
bun scripts/eval-rigor/selftest.ts
bun scripts/scoreboard/build.ts --check
bun scripts/scoreboard/build-site.ts --check
bun runner/prereg/prereg.ts --public
python3 scripts/check-links.py
```

Expected runtime: under 15 seconds on a standard laptop or CI runner.

## Tier 2: Live rerun (paid API, pinned environment, unit-cost formulas)

### Pinned coordinates

- **Preregistration and execution commit:** `46890912987b29a8f0f8ba3ac7afe38872c8cbca` ([PREREGISTRATION.md](PREREGISTRATION.md), [prereg-harbor.json](prereg-harbor.json))
- **Benchmark task pin:** `https://github.com/harbor-framework/terminal-bench-2-1` at commit `d49e28f1e4ddd13d289e85a5f312a66750951932` (52 tasks, tree SHA-256 `76b4a01e975dbdafff0570b829aaaaaf854a827ec13100ad892e4e1c2cddec9f`; each task runs inside its own pinned Terminal-Bench 2.1 Docker image via Harbor `0.24.0` with `override_cpus: 2`, `override_memory_mb: 8192`, `concurrency: 1`)
- **Harness and extension pins:** Pi `1.5.0` (`anthropic:claude-opus-5-5` at `output_config.effort=high`, `thinking.type=adaptive`); stop-gate setup loads `scripts/ideal-harness/extension.ts` (`sha256:c35d8f217a7b031bc4f73780634fa55ae1251a1f9c049af58749b0367f743a1a`) and `layers/stop-gate.ts` (`sha256:3f5b103ee5ad3a40a04280be17e9b8e66acd8c66b2bc01876315723bac54e4c2`) with `--stop-gate --stop-gate-model google:gemini-4-neon --stop-gate-effort high --stop-gate-max-reminds 2` (`maxOutputTokens: 24576`, `timeout_ms: 420000`, fail-open)
- **Pricing table:** [runner/pricing/prices-2026-12-11.json](../../../runner/pricing/prices-2026-12-11.json)
- **Required environment variables (names only):** `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` (plus `UBICLOUD_API_KEY` when running on ephemeral Ubicloud `standard-4` VMs)

### Unit list prices (USD per 1M tokens, `prices-2026-12-11.json`)

| Role | Provider:Model | Input | Output | Cache write (5m) | Cache read |
|---|---|---:|---:|---:|---:|
| Main coding model (both setups) | `anthropic:claude-opus-5-5` | $4.00 | $20.00 | $5.00 | $0.20 |
| Stop-gate observer (`opus-stop-gate` only) | `google:gemini-4-neon` | $3.00 | $15.00 | n/a (implicit) | $0.15 |

### Observed per-trial and per-solve unit costs (for budgeting a live rerun)

Compute expected API spend for any partial or full rerun as `N_trials * mean_usd_per_trial` (or `N_solves * usd_per_solve`, which includes failed attempts and observer calls; deployment cost equals evaluation-inclusive cost because grading uses deterministic Docker pytest verifiers with zero model-judge spend):

| Setup | Mean main Opus USD/trial | Mean Gemini observer USD/trial | Mean total USD/trial | USD/solve [95% CI] |
|---|---:|---:|---:|---|
| `opus-plain` | $0.4558 | $0.0000 | $0.4558 | $0.5387 [$0.3254, $0.7954] |
| `opus-stop-gate` | $0.4473 | $0.0808 | $0.5281 | $0.6780 [$0.4785, $0.9170] |

### Live rerun command sequence

```sh
# Check out the exact preregistered execution commit
git checkout 46890912987b29a8f0f8ba3ac7afe38872c8cbca
bun install --frozen-lockfile

# Clone Terminal-Bench 2.1 at the pinned commit
git clone --filter=blob:none https://github.com/harbor-framework/terminal-bench-2-1 ~/terminal-bench-2-1
git -C ~/terminal-bench-2-1 checkout d49e28f1e4ddd13d289e85a5f312a66750951932

# 1. Half 1 (Attempt 1 across all 52 tasks, 104 trials, interleaved in 13-task chunks; combined counted lease <= 425 per prereg-harbor.json)
bash scripts/frontier-harbor/vm-run.sh \
  --prereg docs/benchmarks/2026-12-opus-stop-gate-52/prereg-harbor.json \
  --name s01-opus --stage half --lease-usd 212.5 \
  --out /tmp/opus-stop-gate-52-half1 --tb21 ~/terminal-bench-2-1

# 2. Verify operational Half-1 gate (zero efficacy peeking) and wait >= 310 s for Anthropic cache TTL isolation

# 3. Half 2 (Attempt 2 across all 52 tasks, remaining 104 trials)
bash scripts/frontier-harbor/vm-run.sh \
  --prereg docs/benchmarks/2026-12-opus-stop-gate-52/prereg-harbor.json \
  --name s01-opus --lease-usd 212.5 \
  --out /tmp/opus-stop-gate-52-half2 --tb21 ~/terminal-bench-2-1 \
  --done /tmp/opus-stop-gate-52-half1/trials.jsonl

# 4. Merge stages and run refusal / contamination audits (pass --markers <json> instead of --allow-no-markers if canary patterns are configured)
bun scripts/frontier-harbor/merge-stages.ts \
  --out /tmp/opus-stop-gate-52-merged \
  --shard s01-opus:half1=/tmp/opus-stop-gate-52-half1 \
  --shard s01-opus:half2=/tmp/opus-stop-gate-52-half2

bun scripts/frontier-harbor/refusals.ts /tmp/opus-stop-gate-52-merged --out /tmp/opus-stop-gate-52-refusals.json
bun scripts/frontier-harbor/audit.ts --results /tmp/opus-stop-gate-52-merged --allow-no-markers --out /tmp/opus-stop-gate-52-audit
printf '{"trial_ids":[]}\n' > /tmp/opus-stop-gate-52-lookup-fails.json  # populate any flagged trial_ids from Step 4's audit

# 5. Assemble per-trial telemetry.jsonl (StopGate52TelemetryRow schema in scripts/ideal-harness/analyze-opus-stop-gate-52.ts,
#    joining merged trials.jsonl with shard proxy-usage.ndjson, proxy-bodies/, and ideal-exposure.jsonl) and run analysis:
bun scripts/ideal-harness/analyze-opus-stop-gate-52.ts \
  --results /tmp/opus-stop-gate-52-merged \
  --telemetry /tmp/opus-stop-gate-52-merged/telemetry.jsonl \
  --refusals /tmp/opus-stop-gate-52-refusals.json \
  --lookup-fails /tmp/opus-stop-gate-52-lookup-fails.json \
  --subsets docs/benchmarks/2026-12-opus-stop-gate-52/subsets.json \
  --out /tmp/opus-stop-gate-52-analysis
```

The original counted execution ran on ephemeral `standard-4` (160 GiB) Ubicloud VMs destroyed immediately after strict teardown pulls. Live provider endpoints can drift over time; expect stochastic variance across repetitions even at identical pins.

## Tier 3: Private evidence (not published in this public repository)

Committed public files under `docs/benchmarks/2026-12-opus-stop-gate-52/` hold every per-trial grade, latency, token and unit-cost receipt, exposure count, refusal audit, contamination audit, and shard attestation needed to reproduce every table and test statistic. Full provider response transcripts, raw proxy capture bodies, container verifier logs, and SQLite billing ledgers stay in the private raw archive linked below.

<!-- data-archive:start (generated from docs/archive/index.json by scripts/archive/raw.ts link) -->
## Data archive

- **Raw trial data (private):** [opus-stop-gate-52-2026-12.manifest.json](https://github.com/garrytan/harness-evals/releases/download/raw-opus-stop-gate-52-2026-12/opus-stop-gate-52-2026-12.manifest.json), sha256 `faa5319ed7c48c4ccfe68724c784d37878f8d41d647c8c7c817e1169ace2ef64`. 8,615 files, 154.5 MB compressed in 1 part, covering all 208 counted trials across 52 public Terminal-Bench 2.1 tasks, 2 attempts and 2 Pi 1.5.0 setups on Claude Opus 5.5 (plain vs Gemini 4 Neon stop-gate observer), pinned to 46890912987b: Half 1 and clean Half 2 shard outputs, proxy bodies, container verifier logs, SQLite billing ledgers and proxy usage logs, the discarded 6-record aborted first Half-2 launch preserved untouched for spend accounting, live API preflight, merged audit receipts and refusal/verifier scan logs. Keys, tokens, sealed material and personal data were stripped before upload; the manifest lists what was removed. Private because raw transcripts, proxy capture bodies, container verifier logs and SQLite billing ledgers carry full provider responses and internal billing records, which are kept private rather than committed to the public repository.
- Format and how to check a download: [raw-archive.md](../../raw-archive.md).

<!-- data-archive:end -->
