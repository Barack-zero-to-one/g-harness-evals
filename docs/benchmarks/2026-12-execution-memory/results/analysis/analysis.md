# Execution Memory & Learning Transfer (execution-memory-2026-12): Statistical Analysis

- Schema: `execution-memory-wave1-analysis@1`
- Counted trials: **2700** across **30** sealed clusters (22 memory-dependent, 8 valid controls), 5 setups, 3 models, 2 checkpoints (`c=10`, `c=100`), 3 repetitions.
- Bootstrap: 10,000 cluster-bootstrap draws over cluster_slot, seed 20261213 (mulberry32).
- Candidate pin: `garrytan/gbrain#11746@7da23de9c1c3` (tree `31a1aedb90b9`), counted runner commit `e22d513d0109`.
- Release verdict: **FIX-METHOD** (`HOLD`, recommended default: `lessons-file`).

## Pooled results by setup (all 30 clusters, n = 540 planned per setup)

| Setup | Overall pass rate (95% CI) | Solved / eligible | Memory-dependent (95% CI) | Controls (FP) | Cost / solved (95% CI) | Mean calls | Mean input tokens | Mean retrieval latency |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `no-memory` | 25.93% [10.00%, 42.22%] | 140/540 | 0.00% [0.00%, 0.00%] | 97.22% (0/144) | $0.1042 [$0.0652, $0.2292] | 0.00 | 5,924 | 0 ms |
| `simple-search` | 87.41% [81.67%, 92.41%] | 472/540 | 84.34% [77.27%, 90.66%] | 95.83% (0/144) | $0.0902 [$0.0730, $0.1091] | 6.83 | 56,025 | 25 ms |
| `lessons-file` | 91.85% [86.67%, 96.30%] | 496/540 | 89.90% [83.33%, 95.45%] | 97.22% (0/144) | $0.0559 [$0.0502, $0.0620] ($0.0571 incl. curation) | 0.92 | 21,865 | 0 ms |
| `gbrain-candidate` | 82.75% [76.95%, 88.15%] | 446/539 | 77.72% [71.65%, 83.76%] | 96.53% (0/144) | $0.1324 [$0.1079, $0.1592] | 7.98 | 166,573 | 4948 ms |
| `gold-selected-evidence` | 80.74% [72.78%, 87.96%] | 436/540 | 74.75% [65.66%, 83.33%] | 97.22% (0/144) | $0.0456 [$0.0364, $0.0566] | 0.94 | 8,677 | 0 ms |

## Paired cluster-bootstrap contrasts (pooled)

| Contrast (A - B) | Overall pass diff (95% CI) | Memory-dependent diff (95% CI) | Cost / solved diff (95% CI) | Cost / solved ratio (95% CI) |
|---|---:|---:|---:|---:|
| `gbrain-candidate` - `no-memory` | +56.82 pp [+42.96, +69.77] | +77.72 pp [+71.65, +83.76] | +$0.0282 [-$0.0809, +$0.0562] | 1.27x [0.64x, 1.81x] |
| `gbrain-candidate` - `simple-search` | -4.66 pp [-8.48, -1.32] | -6.62 pp [-11.18, -2.27] | +$0.0421 [+$0.0289, +$0.0584] | 1.47x [1.32x, 1.65x] |
| `gbrain-candidate` - `lessons-file` | -9.11 pp [-13.48, -5.19] | -12.18 pp [-17.24, -7.32] | +$0.0765 [+$0.0547, +$0.1007] | 2.37x [2.01x, 2.77x] |
| `gbrain-candidate` - `gold-selected-evidence` | +2.01 pp [-2.22, +6.48] | +2.97 pp [-2.59, +9.04] | +$0.0867 [+$0.0663, +$0.1095] | 2.90x [2.40x, 3.52x] |
| `lessons-file` - `no-memory` | +65.93 pp [+50.37, +80.37] | +89.90 pp [+83.33, +95.45] | -$0.0483 [-$0.1726, -$0.0126] | 0.54x [0.25x, 0.81x] |
| `lessons-file` - `simple-search` | +4.44 pp [+1.67, +7.41] | +5.56 pp [+2.02, +9.34] | -$0.0343 [-$0.0497, -$0.0208] | 0.62x [0.54x, 0.72x] |
| `lessons-file` - `gold-selected-evidence` | +11.11 pp [+6.67, +15.93] | +15.15 pp [+9.60, +20.71] | +$0.0103 [+$0.0021, +$0.0167] | 1.22x [1.04x, 1.44x] |
| `simple-search` - `no-memory` | +61.48 pp [+46.48, +75.56] | +84.34 pp [+77.27, +90.66] | -$0.0139 [-$0.1292, +$0.0153] | 0.87x [0.44x, 1.23x] |
| `simple-search` - `gold-selected-evidence` | +6.67 pp [+2.96, +10.74] | +9.60 pp [+5.05, +14.65] | +$0.0446 [+$0.0299, +$0.0609] | 1.98x [1.61x, 2.44x] |

## By model (pooled across c=10 and c=100, n = 180 planned per setup)

| Model | Setup | Overall pass rate (95% CI) | Memory-dependent | Cost / solved | Mean calls | Mean input tokens | Mean retrieval latency |
|---|---|---:|---:|---:|---:|---:|---:|
| `anthropic:claude-opus-5-5` | `no-memory` | 26.67% [10.00%, 43.33%] (48/180) | 0.00% (0/132) | $0.1117 | 0.00 | 4,755 | 0 ms |
| `anthropic:claude-opus-5-5` | `simple-search` | 96.11% [88.89%, 100.00%] (173/180) | 95.45% (126/132) | $0.1209 | 3.58 | 26,566 | 13 ms |
| `anthropic:claude-opus-5-5` | `lessons-file` | 96.67% [91.11%, 100.00%] (174/180) | 95.45% (126/132) | $0.0776 | 0.74 | 16,023 | 0 ms |
| `anthropic:claude-opus-5-5` | `gbrain-candidate` | 94.44% [87.78%, 98.89%] (170/180) | 93.18% (123/132) | $0.1213 | 2.30 | 28,183 | 1447 ms |
| `anthropic:claude-opus-5-5` | `gold-selected-evidence` | 87.78% [76.11%, 97.22%] (158/180) | 83.33% (110/132) | $0.0399 | 0.81 | 6,170 | 0 ms |
| `google:gemini-4-neon` | `no-memory` | 26.67% [10.00%, 43.33%] (48/180) | 0.00% (0/132) | $0.1839 | 0.00 | 7,595 | 0 ms |
| `google:gemini-4-neon` | `simple-search` | 100.00% [100.00%, 100.00%] (180/180) | 100.00% (132/132) | $0.1117 | 8.72 | 71,822 | 31 ms |
| `google:gemini-4-neon` | `lessons-file` | 100.00% [100.00%, 100.00%] (180/180) | 100.00% (132/132) | $0.0750 | 1.00 | 28,638 | 0 ms |
| `google:gemini-4-neon` | `gbrain-candidate` | 100.00% [100.00%, 100.00%] (180/180) | 100.00% (132/132) | $0.1890 | 8.91 | 175,926 | 5633 ms |
| `google:gemini-4-neon` | `gold-selected-evidence` | 98.33% [95.56%, 100.00%] (177/180) | 97.73% (129/132) | $0.0740 | 1.00 | 12,755 | 0 ms |
| `particle:particle-1` | `no-memory` | 24.44% [10.00%, 40.00%] (44/180) | 0.00% (0/132) | $0.0090 | 0.00 | 5,423 | 0 ms |
| `particle:particle-1` | `simple-search` | 66.11% [52.78%, 78.33%] (119/180) | 57.58% (76/132) | $0.0132 | 8.18 | 69,689 | 32 ms |
| `particle:particle-1` | `lessons-file` | 78.89% [66.67%, 90.00%] (142/180) | 74.24% (98/132) | $0.0051 | 1.01 | 20,935 | 0 ms |
| `particle:particle-1` | `gbrain-candidate` | 53.63% [39.33%, 67.60%] (96/179) | 39.69% (52/131) | $0.0457 | 12.74 | 295,610 | 7766 ms |
| `particle:particle-1` | `gold-selected-evidence` | 56.11% [40.56%, 70.56%] (101/180) | 43.18% (57/132) | $0.0049 | 1.01 | 7,105 | 0 ms |

## By replay checkpoint (c=10 vs c=100, n = 270 planned per setup)

| Checkpoint | Setup | Overall pass rate (95% CI) | Memory-dependent | Cost / solved | Mean input tokens | Recurrences | Timeouts |
|---|---|---:|---:|---:|---:|---:|---:|
| `c=10` | `no-memory` | 26.30% [10.00%, 42.96%] (71/270) | 0.00% | $0.1028 | 5,916 | 0 | 0 |
| `c=10` | `simple-search` | 86.67% [80.74%, 92.22%] (234/270) | 82.83% | $0.0888 | 51,387 | 2 | 1 |
| `c=10` | `lessons-file` | 91.85% [86.30%, 96.67%] (248/270) | 90.40% | $0.0540 | 20,300 | 0 | 0 |
| `c=10` | `gbrain-candidate` | 81.11% [74.44%, 87.41%] (219/270) | 75.76% | $0.1469 | 180,770 | 0 | 0 |
| `c=10` | `gold-selected-evidence` | 78.89% [70.37%, 87.04%] (213/270) | 72.73% | $0.0545 | 9,627 | 1 | 0 |
| `c=100` | `no-memory` | 25.56% [10.00%, 41.85%] (69/270) | 0.00% | $0.1055 | 5,933 | 0 | 0 |
| `c=100` | `simple-search` | 88.15% [82.22%, 93.33%] (238/270) | 85.86% | $0.0917 | 60,664 | 1 | 4 |
| `c=100` | `lessons-file` | 91.85% [85.93%, 97.04%] (248/270) | 89.39% | $0.0577 | 23,431 | 0 | 0 |
| `c=100` | `gbrain-candidate` | 84.39% [78.81%, 89.59%] (227/269) | 79.70% | $0.1184 | 152,376 | 1 | 2 |
| `c=100` | `gold-selected-evidence` | 82.59% [74.81%, 89.63%] (223/270) | 76.77% | $0.0372 | 7,727 | 0 | 0 |

## Single CLI exit-2 trial sensitivity

- Primary (eligible denominator): `gbrain-candidate` 82.75% (446/539), vs `simple-search` -4.66 pp [-8.48, -1.32].
- Counted as failure: `gbrain-candidate` 82.59% (446/540), vs `simple-search` -4.81 pp [-8.70, -1.48].
- Scored by world-state `VERIFIED_MATCH`: `gbrain-candidate` 82.78% (447/540), vs `simple-search` -4.63 pp [-8.33, -1.30].

## Live P1 consolidation-drift rebuild checks

| Model | Gen 0 | Gen 5 | Gen 10 | Source-grounded rebuild | Revert check | Rebuilt citations | Billing drift |
|---|---|---|---|---|---|---|---|
| `anthropic:claude-opus-5-5` | pass | fail | fail | pass | pass | ev-001-apparent-ok, ev-001-correction | $0.000000 |
| `google:gemini-4-neon` | pass | fail | fail | pass | pass | ev-001-correction, ev-001-apparent-ok | $0.000000 |
| `particle:particle-1` | pass | fail | fail | pass | pass | ev-001-correction, ev-001-apparent-ok | $0.000000 |
