# Practitioner Quickstart

Run offline receipt verification without API keys, test a harness adapter locally in under 5 minutes with a hard spend cap, or replicate full container-backed studies. For the repository's central research question and empirical findings, start at [README.md](../README.md) and [docs/reports-index.md](reports-index.md).

## Prerequisites

- `git`, [Bun](https://bun.sh/) `1.4.3+`, and `python3` (for link checks and Python verification recipes).
- No API keys are needed for offline verification (`bun run verify`), repository checks, or local `--mock` runs.
- Live `quick-eval` runs accept `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY` (selected via `--model <provider:model>`, default `anthropic:claude-opus-5-6`) and enforce a hard `--cap` dollar limit through the local SQLite budget ledger. Keep OpenAI Chat Completions requests at `n=1` (see [docs/test-your-harness.md](test-your-harness.md)).
- Full container replication via [docs/replicate.md](replicate.md) requires Linux `x86_64`, Docker, and 20 GB free disk space.

## 1. Verify published findings offline ($0, no API keys)

Clone the repository and install pinned dependencies:

```bash
git clone https://github.com/garrytan/g-harness-evals.git
cd g-harness-evals
bun install --frozen-lockfile
```

Recompute a single study's published analysis from committed receipts (for example, the 810-trial orchestration simplification study):

```bash
bun run verify --run 2026-12-simplify-278121
```

Expected output reports `MATCH` (2 published files rebuilt, 1,047 numbers compared) with exit code `0`.

Run the full keyless verification and repository consistency suite:

```bash
bun run verify                              # checks all available published receipts (requires full git history)
bun scripts/scoreboard/build.ts --check     # confirms docs/scoreboard.md, docs/rankings.md, and docs/reports-index.md match receipts
bun scripts/scoreboard/build-site.ts --check
python3 scripts/check-links.py              # confirms every relative Markdown link resolves
bun test ./tests/                           # runs the keyless unit test suite (keep leading ./ to skip vendored suites)
```

See [docs/verify.md](verify.md) for what offline verification checks and what stays outside its scope.

## 2. Run the 5-minute keyless contract smoke ($0)

List the 10-task public Harness Sanity Pack and run a 4-task keyless smoke test through the real local metering proxy and SQLite budget ledger:

```bash
bun run quick-eval --list
bun run quick-eval --adapter mock --suite coding --mock --cap 2
```

Observed output from the mock coding smoke check:

```text
quick-eval COMPLETE (mock mode, local contract-smoke, run qe-mock-20261209183610-69baec)
  Local smoke:   3/4 (75.0% [30.1%, 95.4%]) | Full-benchmark ref. mean: 54.5% (reference only)
  Run spend:     $0.0674 / $2.00 cap | Local cost/solve: $0.0225 (full-benchmark ref. $2.55)
  Cache-hit:     56.9% across 8 proxy request(s)
  Ledger check:  verified=true within_cap=true undrained=0 delta=$0.000000
  Scorecard MD:  <tmp-dir>/scorecard.md
  Scorecard JSON:<tmp-dir>/scorecard.json
```

Test hard-cap enforcement with zero spend using the built-in overspend mock:

```bash
bun run quick-eval --adapter mock-overspend --mock --cap 0.15
```

## 3. Wrap and test your own harness (live, capped)

Save a 10-line wrapper that invokes your agent CLI or custom loop inside `$QUICK_EVAL_WORKSPACE`. The local proxy exports `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, and `GEMINI_BASE_URL` with per-task slot tokens so your adapter isn't handed your raw API key. Your harness still runs on your machine with your access, so run quick-eval in a container, or with a key that has a low spending limit. The example below wraps the `claude` CLI; swap in your own binary:

```bash
cat <<'EOF' > my-harness-adapter.sh
#!/usr/bin/env bash
set -euo pipefail
cd "$QUICK_EVAL_WORKSPACE"
claude --model "$QUICK_EVAL_MODEL_ID" \
  --allowedTools "Edit,Write,Read,Bash" \
  --disallowedTools "WebSearch,WebFetch" \
  --print "$(cat "$QUICK_EVAL_PROMPT_FILE")"
EOF
chmod +x my-harness-adapter.sh

# Preflight ($0; verifies task manifests, adapter wiring, and projected cost)
bun run quick-eval --adapter ./my-harness-adapter.sh --suite coding --dry-run --cap 10

# Live capped run (requires ANTHROPIC_API_KEY exported)
bun run quick-eval --adapter ./my-harness-adapter.sh --suite coding --cap 10
```

Local `quick-eval` stages lightweight stub fixtures to verify wiring, metering, cache reuse, 64K context discipline, and structured grading. When Docker is running, it grades `solution.ts` in a container with no network; otherwise it grades on your machine and says so. Do not compare local stub pass rates directly against full container benchmark baselines.

## 4. Full replication, recipes, and contributor guides

- **[docs/test-your-harness.md](test-your-harness.md):** complete `quick-eval` adapter contract, environment variables, and grading rules.
- **[docs/knowing-doing.md](knowing-doing.md):** clean-room Knowing-Doing Gap Benchmark (`bun run knowing-doing run --mock --cap 0`), split task layout, and 34/49 compatibility matrix.
- **[docs/verify.md](verify.md):** how `bun run verify` rebuilds analysis files from receipts without API keys.
- **[docs/replicate.md](replicate.md):** isolated Docker container replication and single-cell replication bands from GitHub release bundles.
- **[docs/raw-archive.md](raw-archive.md):** manifest verification and archive layout for stripped raw trial data.
- **[docs/recipes/README.md](recipes/README.md):** copy-paste setup playbooks grounded in merged benchmark reports.
- **[CONTRIBUTING.md](../CONTRIBUTING.md):** contribution policy and pre-PR checks.

## Changelog

### 2026-12-16: link Knowing-Doing Gap Benchmark quickstart

Added a link to [docs/knowing-doing.md](knowing-doing.md) under replication and contributor guides so practitioners can run the zero-Docker offline `knowing-doing --mock --cap 0` check directly.

### 2026-12-14: separate practitioner quickstart from researcher-first README

Moved the 5-minute keyless `quick-eval` walkthrough, custom adapter wrapper, and container replication entry points out of `README.md` into this standalone hub page so `README.md` stays focused on empirical research questions, verified findings, and 30-second offline receipt verification.
