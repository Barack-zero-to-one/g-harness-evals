# Additive errata: opus-stop-gate-52 (2026-12-16)

**Status:** Additive post-merge clarification for [docs/benchmarks/2026-12-opus-stop-gate-52/report.md](../../benchmarks/2026-12-opus-stop-gate-52/report.md) (PR #90, merged at `b931dcdb`). No frozen trial receipt, SHA-256 digest, published number, or decision changes. The hash-pinned report stays unmodified.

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

The committed public JSONL files record counts (`stop_gate_checks`, `stop_gate_reminded`, and final grades) rather than full session transcripts. An independent post-merge audit of the private Tier-3 raw archive (`raw-opus-stop-gate-52-2026-12`, documented in [reproduce.md](../../benchmarks/2026-12-opus-stop-gate-52/reproduce.md)) inspected the 3 reminded paired losses and the 2 reminded paired wins:

- **3 reminded paired losses (apparent regressions):** `sanitize-git-repo` (attempts 1 and 2) and `pytorch-model-cli` (attempt 1) all failed after receiving an observer reminder. Trace inspection confirmed the post-reminder edits, while noting verifier-rigidity caveats (strict checks on repository state and output artifacts where follow-up edits disturbed passing conditions).
- **2 reminded paired wins (apparent rescues):** Only **1 of 2** (`configure-git-webserver`, attempt 1) was a confirmed causal code-edit rescue after a reminder. In `video-processing` (attempt 2), the passing output file was already on disk before the observer intervened, and the agent made zero code edits afterward. Across all 26 reminded passes, 25 were already passing or unchanged on disk and 1 was a confirmed code-edit rescue.

Because raw session transcripts stay in the private archive (they contain full provider outputs and harness prompts), this trace-level breakdown is recorded here as an external audit note rather than a public-JSONL recomputation.

## 4. Post-verification maintenance commits merged in PR #90

After the independent non-author verification of [report.md](../../benchmarks/2026-12-opus-stop-gate-52/report.md) (`966a3af7` / `852a2a72`), PR #90 landed two narrow maintenance commits before merge (`b931dcdb`):

- `4bb54303`: aligned deterministic analyzer output parity.
- `29f0dba5`: corrected CLI flag syntax in the Tier-2 live-rerun section of [reproduce.md](../../benchmarks/2026-12-opus-stop-gate-52/reproduce.md).

Neither commit modified any frozen trial receipt, SHA-256 checksum, analysis value, or decision.

## Verification

Offline verification of the frozen study remains unchanged:

```sh
bun run verify --run 2026-12-opus-stop-gate-52
```
