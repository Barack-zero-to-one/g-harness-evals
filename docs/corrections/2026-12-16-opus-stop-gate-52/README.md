# Additive errata: opus-stop-gate-52 (2026-12-16)

**Status:** Additive post-merge errata for [docs/benchmarks/2026-12-opus-stop-gate-52/report.md](../../benchmarks/2026-12-opus-stop-gate-52/report.md) (PR #90, merged at `b931dcdb`). No frozen trial receipt, SHA-256 digest, published numeric score, confidence interval, or decision changes; Section 3 revises the post-hoc qualitative rescue description of `video-processing` (attempt 2) at `report.md:232` from 2 causal code-edit rescues to 1 based on the 2026-12-16 private Tier-3 archive audit. The hash-pinned report stays unmodified.

See also the plain-English synthesis note in the Research Journal: [docs/research-journal/2026-12-14-opus-stop-gate-52.md](../../research-journal/2026-12-14-opus-stop-gate-52.md).

## 1. Observer model changed between Ideal Harness v2 and this 52-task test

The earlier 18-task study ([2026-12-ideal-harness-v2](../../benchmarks/2026-12-ideal-harness-v2/report.md)) produced the descriptive +11.1 percentage-point hint that motivated this follow-up (26/36 solves vs 22/36 for plain Pi `1.5.0`). That earlier study ran **same-family** `anthropic:claude-opus-5-5` as the stop-gate observer ([prereg-harbor.json](../../benchmarks/2026-12-ideal-harness-v2/prereg-harbor.json)).

This 52-task study switched the observer to **cross-family** `google:gemini-4-neon` (reasoning effort high) while keeping the coding agent pinned to `anthropic:claude-opus-5-5` in Pi `1.5.0`. On the 18 shared tasks, plain Pi `1.5.0` also moved from 22/36 (61.1%) in the earlier run to 27/36 (75.0%) here, whereas the stop-gate setup dropped from 26/36 (72.2%) to 19/36 (52.8%). The reversal on those 18 tasks therefore mixes two factors: switching to the cross-family observer and run-to-run variance on a small subset with narrower headroom.

## 2. Full count of checked-and-approved failures in committed telemetry

Across all 104 stop-gate attempts in committed [telemetry.jsonl](../../benchmarks/2026-12-opus-stop-gate-52/results/merged/telemetry.jsonl), **6 attempts** were checked by the observer, approved to stop without a reminder (`stop_gate_checks > 0`, `stop_gate_reminded = 0`), and still failed the task verifier:

- **4 paired losses where plain Pi passed:** `query-optimize` (attempt 1), `make-doom-for-mips` (attempt 1), `install-windows-3.11` (attempt 2), and `model-extraction-relu-logits` (attempt 2).
- **2 both-fail ties:** `filter-js-from-html` (attempt 1) and `video-processing` (attempt 1).

Both counts are reproducible offline at $0 directly from committed `telemetry.jsonl`.

## 3. Trace-level audit of reminded failures and apparent rescues (private Tier-3 archive)

The committed public JSONL files record counts (`stop_gate_checks`, `stop_gate_reminded`, and final grades; for example, `telemetry.jsonl` confirms `stop_gate_checks = 2`, `stop_gate_reminded = 1`, and `grade = pass` on both `configure-git-webserver/a1` and `video-processing/a2`) rather than full session transcripts. A post-merge audit (2026-12-16, conducted by the study maintainers against the private Tier-3 archive `raw-opus-stop-gate-52-2026-12`, manifest SHA-256 `faa5319ed7c48c4ccfe68724c784d37878f8d41d647c8c7c817e1169ace2ef64` in [reproduce.md](../../benchmarks/2026-12-opus-stop-gate-52/reproduce.md), trial paths `trials/opus-stop-gate/configure-git-webserver/a1` and `trials/opus-stop-gate/video-processing/a2`) inspected the 3 reminded paired losses and the 2 reminded paired wins:

- **3 reminded paired losses (apparent regressions):** `sanitize-git-repo` (attempts 1 and 2) and `pytorch-model-cli` (attempt 1) all failed after receiving an observer reminder. Trace inspection confirmed the post-reminder edits, while noting verifier-rigidity caveats (strict checks on repository state and output artifacts where follow-up edits disturbed passing conditions).
- **2 reminded paired wins (revising `report.md:232`'s qualitative narrative):** Frozen `report.md:232` described both `configure-git-webserver` (attempt 1) and `video-processing` (attempt 2) as observer rescues (stating that on `video-processing/a2`, Opus reran verification and fixed a `toml` output path mismatch). Re-inspecting the archived transcript for `video-processing/a2` found that only **1 of 2** (`configure-git-webserver`, attempt 1) was a confirmed causal code-edit rescue after a reminder; on `video-processing/a2`, the passing output file was already on disk before the observer intervened, with zero code edits afterward. Across all 26 reminded passes, 25 were already passing or unchanged on disk and 1 was a confirmed code-edit rescue.

**Verification boundary:** Because raw session transcripts remain in the private Tier-3 archive (`raw-opus-stop-gate-52-2026-12`, kept private because raw proxy captures hold full provider responses and billing ledgers), this revision of `report.md:232`'s qualitative trace narrative cannot be independently verified from Tier-1 public JSONL files alone. All quantitative scores, intervals, and decisions remain unchanged and 100% verifiable offline.

## 4. Post-verification maintenance commits merged in PR #90

After the independent non-author verification of [report.md](../../benchmarks/2026-12-opus-stop-gate-52/report.md) (`966a3af7` / `852a2a72`), PR #90 landed two narrow maintenance commits before merge (`b931dcdb`):

- `4bb54303`: hardened fail-closed analyzer parity checks and review polish across 6 files (`scripts/ideal-harness/analyze-opus-stop-gate-52.ts`, `tests/opus-stop-gate-52-analyze.test.ts`, `docs/benchmarks/2026-12-opus-stop-gate-52/reproduce.md`, `docs/backfill-inventory.md`, `docs/reports-index.md`, and `docs/scoreboard/reports.json`).
- `29f0dba5`: corrected Tier-2 refusals/audit CLI flag syntax in [reproduce.md](../../benchmarks/2026-12-opus-stop-gate-52/reproduce.md).

Neither commit modified any frozen trial receipt, SHA-256 checksum, analysis value, or decision.

## Verification

Offline verification of the frozen study remains unchanged:

```sh
bun run verify --run 2026-12-opus-stop-gate-52
```
