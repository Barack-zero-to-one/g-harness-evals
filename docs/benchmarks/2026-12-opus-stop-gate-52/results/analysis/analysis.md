# Opus Stop-Gate 52-Task Confirmation: Deterministic Analysis

Run: `opus-stop-gate-52-2026-12` · 208 scored trials (52 tasks x 2 attempts x 2 Pi 1.5.0 setups on Claude Opus 5.5 high effort) · seed 7, 10,000 task-clustered draws, single primary contrast (family size 1).

- **Preregistered verdict:** `keep_plain` (discriminating tasks: 10/10 floor; solve bar: false; cost-per-solve bar: false)

## Per-setup summary

| Setup | Solves | Pass rate (95% CI) | pass^2 (95% CI) | pass@2 (95% CI) | Rerun flip (95% CI) | USD/solve (95% CI) | USD/trial | Median / p90 wall | Timeouts | Cache hit (vs plain) | Safety (term / any-main / any-prov) |
|---|---:|---|---|---|---|---|---:|---|---:|---|---|
| opus-plain | 88/104 | 84.6% [75.0%, 93.3%] | 80.8% [69.2%, 90.4%] | 88.5% [78.8%, 96.2%] | 7.7% [1.9%, 15.4%] | $0.54 [$0.33, $0.80] | $0.46 | 163.5s / 1261.2s | 4 | 94.12% | 9 / 9 / 9 |
| opus-stop-gate | 81/104 | 77.9% [67.3%, 87.5%] | 73.1% [61.5%, 84.6%] | 82.7% [71.2%, 92.3%] | 9.6% [1.9%, 17.3%] | $0.68 [$0.48, $0.92] | $0.53 | 249.4s / 1392.0s | 7 | 92.81% (-1.30 pp) | 9 / 9 / 9 |

## Primary contrast and secondary sensitivities (opus-stop-gate minus opus-plain)

| Slice | Tasks (pairs) | Solves (SG vs plain) | Solve delta (95% CI) | Tasks B>A / B<A / tied | Sign-flip p | Boot p | NI(-3 pp) p | CPS (SG vs plain) | CPS ratio (95% CI) | CPS boot p |
|---|---:|---|---|---|---:|---:|---:|---|---|---:|
| Primary (all 52 tasks) | 52 (104) | 81/104 vs 88/104 | -6.73 pp [-13.46 pp, +0.00 pp] | 2 / 8 / 42 | 0.0915 | 0.0549 | 0.8394 | $0.68 vs $0.54 | 1.26x [1.02x, 1.67x] | 0.0303 |
| fresh_34 (outside v2 counted) | 34 (68) | 62/68 vs 61/68 | +1.47 pp [-2.94 pp, +5.88 pp] | 2 / 1 / 31 | 1.0000 | 0.7780 | 0.0152 | $0.48 vs $0.37 | 1.32x [1.04x, 1.75x] | 0.0193 |
| untouched_29 (outside v2 counted + pilot) | 29 (58) | 54/58 vs 54/58 | +0.00 pp [+0.00 pp, +0.00 pp] | 0 / 0 / 29 | 1.0000 | 1.0000 | n/a | $0.47 vs $0.37 | 1.25x [0.99x, 1.70x] | 0.0611 |
| v2_overlap_18 (shared with ideal-harness-v2) | 18 (36) | 19/36 vs 27/36 | -22.22 pp [-36.11 pp, -8.33 pp] | 0 / 7 / 11 | 0.0156 | 0.0005 | 0.9981 | $1.31 vs $0.93 | 1.41x [0.99x, 2.43x] | 0.0591 |
| unblocked_pairs_terminal_main | 48 (95) | 81/95 vs 88/95 | -7.37 pp [-14.74 pp, -1.04 pp] | 2 / 8 / 38 | 0.0978 | 0.0445 | 0.9100 | $0.68 vs $0.54 | 1.26x [1.02x, 1.68x] | 0.0257 |
| unblocked_pairs_any_provider | 48 (95) | 81/95 vs 88/95 | -7.37 pp [-14.74 pp, -1.04 pp] | 2 / 8 / 38 | 0.0978 | 0.0445 | 0.9100 | $0.68 vs $0.54 | 1.26x [1.02x, 1.68x] | 0.0257 |
| timeout_as_fail | 52 (104) | 78/104 vs 86/104 | -7.69 pp [-14.42 pp, -0.96 pp] | 2 / 9 / 41 | 0.0543 | 0.0297 | 0.8969 | $0.70 vs $0.55 | 1.28x [1.02x, 1.72x] | 0.0289 |
| excluding_observer_inflight_timeouts | 52 (103) | 80/103 vs 87/103 | -6.80 pp [-13.59 pp, +0.00 pp] | 2 / 8 / 42 | 0.0915 | 0.0549 | 0.8410 | $0.68 vs $0.54 | 1.26x [1.02x, 1.67x] | 0.0319 |

## Wire, parity, and cooldown invariants

- Plain launch checks ok: 104/104; stop-gate launch checks ok: 104/104; plain exposure files: 0/104; plain Google calls: 0
- Anthropic wire compliance: 2813/2813 calls at output_config.effort=high and thinking.type=adaptive (2813 captured)
- Google observer 1:1 parity: 120 proxy calls == 120 captured == 120 thinkingLevel=high == 120 maxOutputTokens=24576 == 120 submit_stop_gate_decision == 119 stop_gate_checked + 1 observer_inflight_timeouts (exact=true)
- Observer errors: 0/119; observer safety refusals: 0/120
- Half 1 -> Half 2 cooldown: 3592.8s to Half-2 attestation / 3599.6s trial-to-trial (floor >= 310s; passed=true)
