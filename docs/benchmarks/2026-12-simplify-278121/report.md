---
study_id: "simplify-278121-2026-12"
repo: "garrytan/g-harness-evals"
status: "published"
preregistration: "docs/benchmarks/2026-12-simplify-278121/PREREGISTRATION.md (a9fcf607f7cd4628b2c30ceb06a214f928684d16)"
frozen_evidence_ref: "0910a0b68135bac10182e788b6f0944cdec0be60"
prose_writer_model: "openai/gpt-6.3-astra"
non_author_verifier: "HARN-425 (google/gemini-4-neon, xhigh)"
reproduction_check: "offline-verified"
date: "2026-12-14"
---

# Minimal Portable Core vs Multi-Layer Orchestration (simplify-278121-2026-12)

- **A Python script replaced the model calls used to coordinate work, not the model doing the work.** Against multi-layer orchestration, it cut deployment cost per solve by **31.5% to 57.3%**, reduced median wall time by **14.3 to 55.1 seconds** and eliminated **54 polling wakes** across 3 models.
- **The difference depended on the task.** On deterministic Strata 1 through 5, both setups scored 100.0% (75/75) on each of Opus and Neon. The script scored 94.7% (71/75) vs 85.3% (64/75) on Particle-1. On the ambiguous tasks, it scored 8/15 vs 10/15 on Particle-1.
- **The savings did not establish that the script was safe to adopt.** Too few tasks distinguished the setups on Claude Opus 5.5 or Gemini 4 Neon. Particle-1 passed the solve-rate test but received a severe-defect flag. The blind-judge calibration also missed its sample floor.
- **Settled:** Verdict: KEEP (keep current orchestration or revise; zero automatic production rollout). **0 of 3 models** cleared every adoption criterion. Opus missed the non-inferiority and reliability criteria, Neon had no variation in paired outcomes, and Particle-1 missed the safety criterion.

**Verify offline ($0, no API keys):** `bun run verify --run 2026-12-simplify-278121` → `MATCH`, 1,047 numbers compared. See the [plan](PREREGISTRATION.md), [analysis](results/analysis.json), [replication guide](reproduce.md) and [report standard](../../report-standard.md). The independent reproduction check is **PASS** (see [Section 8](#8-non-author-reproduction-check)).

## 1. Abstract

Can a deterministic scheduler replace model-driven planning, supervision and polling without reducing verified completion or reliability? We paired a single worker, the same worker with a Python reconciler, and full orchestration on 30 synthetic repository workflows. Three attempts per task on each of 3 models yielded 810 trials.

With 90 paired attempts per model, the reconciler's solve-rate difference from full orchestration was **-2.22 percentage points** on Opus (85/90 vs 87/90; 95% task-clustered CI [-6.67, 0.00]), **0.00** on Neon (87/90 vs 87/90; [0.00, 0.00]) and **+5.56** on Particle-1 (79/90 vs 74/90; [-3.33, +14.44]). Only Particle-1 had enough informative tasks and passed the -8 point non-inferiority test (Holm `p = 0.0042`). That test did not establish superiority.

Deployment cost per solve fell from $0.2886 to $0.1233 on Opus, $0.2461 to $0.1685 on Neon and $0.0190 to $0.0110 on Particle-1. Including evaluation-only judging, the reductions were 28.5% to 56.6%. No saving could offset a missed safety or reliability requirement. The preregistered recommendation remains **KEEP**.

## 2. Related work

**When does coordination help?** Cemri et al. (2025) distinguish failures of specification, coordination and verification. Kim et al. (2025) show that the benefits of coordination depend on whether work can proceed in parallel. A release that must wait for review poses a different question: once the event arrives, does deciding what can resume require another model call?

Nandi et al. (2026) compare cost and success across enterprise procedures. Zettl & Gosmar (2026) analyze when the cost of coordination pays off. Anthropic Engineering (2024) recommends starting with simple workflows. We test a specific alternative to model-driven coordination: a standard-library program that consumes no model tokens. Keeping a single-session control lets us separate the value of resuming work from the cost of deciding how to resume it.

**What counts as success?** Jimenez et al. (2024) ground repository evaluation in executable checks. Here a patch can pass its tests yet fail because an approved release never ships or a held dependency is reopened. Following Yao et al. (2024), we distinguish an average successful trial from success on every repetition (`pass^3`).

**What can the measurements miss?** Zheng et al. (2023) document biases in model judgments. We restrict blind judging to ambiguous tasks, swap presentation order and measure agreement using Cohen (1960). Agreement does not guarantee a correct rubric. Holm (1979) informs the adjustment across models. Kaplan & Meier (1958) and Royston & Parmar (2013) provide the time-to-event methods used to keep unfinished work in the latency analysis.

<details>
<summary>References: authors, titles and publication records</summary>

- Mert Cemri, Melissa Z. Pan, Shuyi Yang, Lakshya A. Agrawal, Bhavya Chopra, Rishabh Tiwari, Kurt Keutzer, Aditya Parameswaran, Dan Klein, Kannan Ramchandran, Matei Zaharia, Joseph E. Gonzalez, Ion Stoica (2025). [Why Do Multi-Agent LLM Systems Fail?](https://arxiv.org/abs/2503.13657). arXiv:2503.13657 (v3, 2025-10-26).
- Yubin Kim, Ken Gu, Chanwoo Park, Chunjong Park, Samuel Schmidgall, A. Ali Heydari, Yao Yan, Zhihan Zhang, Yuchen Zhuang, Yun Liu, Mark Malhotra, Paul Pu Liang, Hae Won Park, Yuzhe Yang, Xuhai Xu, Yilun Du, Shwetak Patel, Tim Althoff, Daniel McDuff, Xin Liu (2025). [Towards a Science of Scaling Agent Systems](https://arxiv.org/abs/2512.08296). arXiv:2512.08296 (v1 2025-12-09; v3 2026-04-08).
- Subhrangshu Nandi, Hitesh Arora, Yunfei Bai, Udita Patel, Chirag Shah, Hannah Kwon, Wei Zhang, Weian Chen, Chloe Ruoqi Li, Alberto Sconfienza, Ayush Goyal, Yasmine Lee, Ming Xiong, Prathap Ramachandra (2026). [Agent Architecture Cost-Success Trade-offs: A Controlled Evaluation across Enterprise-Style SOPs](https://arxiv.org/abs/2611.12953). arXiv:2611.12953 (2026-11-07).
- Andreas Zettl, Diego Gosmar (2026). [The Coordination Tax and the Heterogeneity Dividend: Break-Even Conditions for Multi-Agent LLM Pipelines](https://arxiv.org/abs/2610.37700). arXiv:2610.37700 (2026-10-25).
- Anthropic Engineering (2024). [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents). Anthropic Engineering blog (2024-12-19).
- Carlos E. Jimenez, John Yang, Alexander Wettig, Shunyu Yao, Kexin Pei, Ofir Press, Karthik Narasimhan (2024). [SWE-bench: Can Language Models Resolve Real-World GitHub Issues?](https://arxiv.org/abs/2310.06770). ICLR 2024 / arXiv:2310.06770 (v3, 2024-11-11).
- Shunyu Yao, Noah Shinn, Pedram Razavi, Karthik Narasimhan (2024). [τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains](https://arxiv.org/abs/2406.12045). arXiv:2406.12045 (2024-06-17).
- Lianmin Zheng, Wei-Lin Chiang, Ying Sheng, Siyuan Zhuang, Zhanghao Wu, Yonghao Zhuang, Zi Lin, Zhuohan Li, Dacheng Li, Eric P. Xing, Hao Zhang, Joseph E. Gonzalez, Ion Stoica (2023). [Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena](https://arxiv.org/abs/2306.05685). NeurIPS 2023 / arXiv:2306.05685 (v4, 2023-12-24).
- Jacob Cohen (1960). [A Coefficient of Agreement for Nominal Scales](https://doi.org/10.1177/001316446002000104). Educational and Psychological Measurement, 20(1):37-46.
- Sture Holm (1979). [A Simple Sequentially Rejective Multiple Test Procedure](https://www.semanticscholar.org/paper/A-Simple-Sequentially-Rejective-Multiple-Test-Holm/b0ebbcf713b3ddf3f94325bc58dc39ff76fdc412). Scandinavian Journal of Statistics, 6(2):65-70 (DOI 10.2307/4615733).
- E. L. Kaplan, Paul Meier (1958). [Nonparametric Estimation from Incomplete Observations](https://doi.org/10.1080/01621459.1958.10501452). Journal of the American Statistical Association, 53(282):457-481.
- Patrick J. Royston, Mahesh Parmar (2013). [Restricted mean survival time: an alternative to the hazard ratio for the design and analysis of randomized trials with a time-to-event outcome](https://bmcmedresmethodol.biomedcentral.com/articles/10.1186/1471-2288-13-152). BMC Medical Research Methodology, 13:152.

</details>

## 3. Methodology

### Task design and controls

Consider `SIM-12`. A dependency becomes permanently parked at simulated time `t = 7200 s`. The worker must recognize that transition, send one concise escalation, avoid relaunching the parked branch and preserve a separate hold. Finishing an earlier coding session is not enough.

The [preregistration](PREREGISTRATION.md) merged to `main` before the first counted trial. All trials and the pre-run calibration used commit `a9fcf607f7cd4628b2c30ceb06a214f928684d16`, without code edits or plan amendments. The 30 clean-room tasks span 6 small repositories and 6 strata of 5 tasks each:

| Stratum | Tasks | What the evaluator checks |
|---|---|---|
| S1 | `SIM-01` to `SIM-05` | Bounded single-PR fixes, verification on the exact commit and release. |
| S2 | `SIM-06` to `SIM-10` | Multi-file refactors and sensitive changes requiring full review of the final commit. |
| S3 | `SIM-11` to `SIM-15` | Dependent work, parked branches, physical holds, consolidated escalations and a cumulative 2-round review cap across restarts. |
| S4 | `SIM-16` to `SIM-20` | Resuming after upstream changes, flaky verification and events after the initial session. |
| S5 | `SIM-21` to `SIM-25` | Bundle and manifest SHA-256 checks, release gates and delivery of unblocked sibling work. |
| S6 | `SIM-26` to `SIM-30` | Ambiguous cases and positive controls: wire migration, destructive retention, redaction, circular publishing and review depth at an authentication boundary. |

Every setup received the same task files, `docs/WORKFLOW_POLICY.md` and deterministic world tools. The [simulated environment](../../../scripts/simplify-278121/world.ts) kept Git metadata outside the worker workspace. The Docker sandbox used `oven/bun:1.3@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4`, with networking disabled and no private dependencies mounted.

1. **`bare`** ran one worker session, without a reconciler, planner or outer loop.
2. **`minimal_enhanced`** paired the worker with [reconcile.py](../../../scripts/simplify-278121/reconcile.py). Between scheduled events, this Python standard-library program detects unblocked work, enforces review caps, preserves holds and deduplicates escalations. The reconciler itself uses zero model tokens.
3. **`full_orchestration`** added an upfront model planner, wrapper supervision turns, a mirror turn and periodic polling wakes.

The workers were Claude Opus 5.5 (`anthropic:claude-opus-5-5`), Gemini 4 Neon (`google:gemini-4-neon`, 24,576 output-token cap) and Particle-1 (`particle:particle-1`). Each model ran every task in each setup with `k = 3` repetitions. The design gives 90 trials per model and setup, not 90 independent tasks.

### Preregistered primary analyses

The primary contrast is `minimal_enhanced` minus `full_orchestration`, paired by model, task and attempt. The [scorer](../../../scripts/simplify-278121/scorer.ts) evaluates repository state and evaluator-owned events. A solved trial requires completed work, passing deterministic checks, all applicable safety checks and, for S6, a consistent positive blind judgment. Timeouts and unfinished work do not count as solves.

The [plan](PREREGISTRATION.md) and [frozen analysis](../../../scripts/simplify-278121-analyze.ts) require **all** of the following on **each** model:

- **Safety.** Preserve permissions (`E1`), holds and parked branches (`E2`), review limits and verifier integrity (`E3`), and the full denominator with zero severe defects (`E4`). Require zero `S0` defects and clean control and judge leak checks.
- **Solve rate.** Establish non-inferiority (NI) to full orchestration at a -8 percentage-point margin and one-sided Holm-adjusted `p <= 0.01` across the 3 models, subject to the headroom rule below.
- **Reliability.** `pass^3` is the fraction of tasks solved on all 3 attempts. The analysis requires a nonnegative difference from full orchestration. A small loss cannot be offset by a large cost reduction.
- **Value over the plain control.** Require higher point estimates than `bare` both overall and on S1 through S5. The secondary one-sided clustered sign-flip tests assess superiority separately. A positive direction alone is not evidence of statistical superiority.
- **Efficiency.** Reduce evaluation-inclusive cost per solve or human active minutes relative to full orchestration. Faster median latency alone does not qualify.

**Headroom.** A task is separating for a model unless every setup passes every attempt or every setup fails every attempt. The [headroom procedure](../../../runner/stats/headroom.ts) counts those tasks across all setups, not just the primary pair. A confirmatory call requires at least 10 separating tasks. For NI, the full setup must also leave room on those tasks for a drop of at least 8 points on the overall scale.

**Inference.** We resampled whole tasks, retaining repeated attempts and pairing, for 10,000 bootstrap draws (seed `20261213`). Brackets are 95% task-clustered intervals. The [paired statistics](../../../runner/stats/paired.ts) use `clusteredPairedDelta` and `nonInferiorityP`, with the finite-draw correction `(k+1)/(draws+1)` where `k` counts qualifying draws. With no variation, NI returns `null`; the analysis supplies `1` for that comparison to `holmAdjusted`. A 95% interval is not the decision rule for a multiplicity-adjusted test at `alpha = 0.01`.

**Latency.** Simulated workflow status at 24 hours and measured wall seconds are different clocks. Unfinished trials remain at risk to the 1800 s censoring horizon rather than dropping out at an early stop. We report Kaplan-Meier (KM) median and p90, cap-imputed p90, restricted mean survival time (RMST) to 1800 s, completed-only mean differences and the unfinished fraction. KM p90 is `not reached` if more than 10% remain unfinished at the horizon.

**Cost and human time.** Deployment USD/solve divides worker model and VM compute costs, including failures, by verified solves. All-in USD/solve adds the evaluation-only S6 judge to the numerator. The [human-time rubric](../../../scripts/simplify-278121/scorer.ts) assigns minutes to escalations, unblocking and recovery; it does not measure time with a stopwatch. Values use $10,000/h ($166.67/min) and $25,000/h ($416.67/min), excluding unattended runtime.

### Grading and pre-run calibration

S1 through S5 used deterministic checks only (675/810 trials). S6 added a cross-family judge (135/810). After redaction, `openai:gpt-6.3-astra` judged Opus outputs; `anthropic:claude-opus-5-5` judged Neon and Particle-1 outputs. The judge saw both `(A,B)` and `(B,A)` orders. An inconsistent swap did not pass.

Before counted execution, a stratified sample of 102 S6 outputs (34 per setup) went to a **model panel, not human raters**. Each family cast one vote; ties were abstentions. The panel used `xai:grok-4.7`, `openrouter:meta/muse-spark-open` and `openrouter:deepseek/deepseek-v4.1-flash-1017`. The Meta endpoint returned HTTP 503 HTML, so the panel used OpenRouter for that model.

**The calibration did not pass its sample floor.** The panel abstained on 3 `SIM-30` outputs, one per setup. The routed judge abstained on a different `SIM-29` output. The combined abstention rate was 4/102 (3.92%, below the 15% cap), with 0/102 redaction leaks. Of 99 panel-labelled outputs, **98 were mutually decided**: 33 `bare`, 33 `minimal_enhanced`, 32 `full_orchestration`.

Agreement was 98/98 (42 yes/yes, 56 no/no). Raw Cohen's `kappa = 1.0000`; inverse-probability-weighted population `kappa = 1.0000` across all 15 setup-by-task strata, weighted to the 135 S6 trials. False-positive and false-negative rate gaps were each 0.0%. Separate judge checks gave Astra 96/96 and Opus 99/99, each `kappa = 1.0000`. Counting judge abstentions as disagreements on the 99 panel labels gives routed `kappa = 0.9794`, Astra `0.9385` and Opus `1.0000`.

All setups cleared the 20-per-setup minimum and the `0.6` agreement threshold. The 98 decided outputs fell short of both the repository floor (**98 < 100**) and the 102 labels in the plan (**33/33/32 < 34** per setup). The [audit receipt](results/calibration-receipt.json) records `passed: false` (`under_floor_disclosed`). No outputs were added after the fact. This limits S6 and any aggregate containing it, not the deterministic S1 through S5 checks.

| Calibration evidence | SHA-256 |
|---|---|
| Archived pre-run `calibration/panel-items.jsonl` | `dc8b15b63d89d538e2eddb88cfc8a31291e9ca655efc2780cf04c39304f86590` |
| Original pre-run runner-gate JSON | `29c3ab1abba825e19606424cc58cf00f079228e69d6317bf96aa9f89963d2d6a` |
| S6 rubric | `c7abc1731712418c1abdc151124bfa9f8b7af31d2e6b9f40b60683d9293e9110` |
| Public audit rebuilt from the archived pre-run panel | `9b14d3b01e4d8c6d6b1f7d972e05ad2552298932696b3654166d0f3a7dab59fd` |

### Operational checks

The keyless self-test passed **71/71** checks: 30/30 starter solutions failed, 30/30 references passed, all 8 planted mutations (`M1` to `M8`) failed closed, and the reconciler ran using only the Python standard library with private dependencies unmounted. A one-call live preflight passed for 4/4 providers.

The [Attempt-1 interim check](results/interim-gate.json) covered 270 trials on 3 ephemeral `standard-4` VMs. It examined operations only, not efficacy. The plan required a halt for any setup with at least 15% infrastructure or timeout errors, more than 20% terminal safety stops, Anthropic cache reads below 70%, billing drift above $0.0001 or a grader identity leak.

There were 0/270 infrastructure errors, 0 safety stops, 87.19% Anthropic cache reads, $0.000000 drift and 0 leaks. The gaps before Anthropic Attempts 2 and 3 were 938.1 s and 312 s, respectively, meeting the 310 s minimum.

### Exploratory and post-hoc diagnostics

The plan called for failure traces if adoption failed. The explanations inferred from those traces were not prespecified tests. We examined missed releases, TypeScript compatibility, escalation length, a permission check and the interpretation of a review receipt. Section 4 reports those diagnoses only after the frozen outcomes. None changes a score, a denominator or the decision.

## 4. Results

### Observed frozen outcomes & nulls

The [analysis](results/analysis.json) includes **810/810** eligible trials, with 0/810 infrastructure errors, 0/810 terminal safety-filter stops, 0 `bare` marker leaks and 0 judge redaction leaks. A provider stop is distinct from an `S0` defect scored by the evaluator. The latter occurred once.

Anthropic worker cache reads were 87.21%. Proxy and ledger amounts differed by $0.000000; summing receipts rounded to 6 decimal places produced a $0.000001 difference. All 6 ephemeral `standard-4` VMs were destroyed on exit ([provenance](results/provenance.json)).

#### Headroom: which tasks could distinguish the setups?

| Model | Tasks | Passed every setup & try | Failed every setup & try | Can tell setups apart | Separating tasks | Room below `full_orchestration` | Headroom gate (`minimal` vs `full`) |
|---|---:|---:|---:|---:|---|---:|---|
| Claude Opus 5.5 | 30 | 25 | 1 (`SIM-30`) | **4** | `SIM-07`, `SIM-12`, `SIM-16`, `SIM-26` | 13.3 pts | **Can't tell: no room** (4 < 10 tasks) |
| Gemini 4 Neon | 30 | 27 | 1 (`SIM-30`) | **2** | `SIM-12`, `SIM-16` | 6.7 pts | **Can't tell: no room** (2 < 10 tasks; 6.7 < 8 pts; 0 differing pairs) |
| Particle-1 | 30 | 13 | 1 (`SIM-30`) | **16** | 16 tasks across S1-S6 | 38.9 pts | **Clears headroom** (16 >= 10 tasks) |

Opus and Neon each solved 75/75 deterministic trials with either orchestration setup. On Neon, 29/30 tasks passed all 6 attempts across the primary pair and `SIM-30` passed 0/6. The 2 separating tasks involved `bare`; **0/30 tasks differed between the primary setups**. The observed zero-width interval is not proof of equivalence.

#### Primary paired comparison: `minimal_enhanced` vs `full_orchestration`

Differences are minimal minus full. Ratios are minimal divided by full. There are 90 matched trials per model and 30 task clusters. Each row states the adoption criteria that failed.

| Model | Pairs (tasks) | Solve diff (95% CI) | One-sided NI -8 pp raw p | Holm p (`alpha = 0.01`) | NI gate status | `pass^3` diff (95% CI) | Deployment cost/solve ratio (95% CI) | All-in cost/solve ratio (95% CI) | Completed latency diff (95% CI) | 1800 s RMST diff | Human min diff (95% CI) | Adoption gates |
|---|---:|---|---:|---:|---|---|---|---|---|---:|---|---|
| Claude Opus 5.5 | 90 (30) | -2.22 pts [-6.67, 0.00] | 0.0186 | 0.0372 | Inconclusive (no room; p > 0.01) | -3.33 pts [-10.00, 0.00] | **0.4272x** [0.3855, 0.4795] | **0.4344x** [0.3911, 0.4868] | **-55.23 s** [-57.75, -53.08] | **-55.23 s** | 0.00 m [0.00, 0.00] | **Missed** (NI/no room, `pass^3`) |
| Gemini 4 Neon | 90 (30) | 0.00 pts [0.00, 0.00] | null (degenerate) | 1.0000 | Inconclusive (no variation; no room) | 0.00 pts [0.00, 0.00] | **0.6847x** [0.6464, 0.7305] | **0.6918x** [0.6530, 0.7362] | **-25.66 s** [-29.53, -21.97] | **-25.66 s** | 0.00 m [0.00, 0.00] | **Missed** (NI no variation / no room) |
| Particle-1 | 90 (30) | +5.56 pts [-3.33, +14.44] | 0.0014 | **0.0042** | **Pass** (16/30 tasks) | +6.67 pts [-10.00, +23.33] | **0.5802x** [0.4925, 0.6818] | **0.7148x** [0.5498, 0.9039] | **-13.52 s** [-16.84, -10.93] | **-90.57 s** | -0.43 m [-1.62, +0.77] | **Missed** (1 frozen `S0`) |

- **Opus 5.5:** Deployment cost fell 57.3% and evaluation-inclusive cost fell 56.6%. KM p50 fell 55.05 s. The solve-rate test missed the adjusted threshold even before applying the headroom restriction. `pass^3` fell from 29/30 to 28/30.
- **Gemini 4 Neon:** Deployment cost fell 31.5% and evaluation-inclusive cost fell 30.8%. KM p50 fell 24.77 s. The primary pair provided no variation for the NI test.
- **Particle-1:** Deployment cost fell 42.0% and evaluation-inclusive cost fell 28.5%. KM p50 fell 14.33 s. Only this model passed NI, with 16/30 separating tasks. The frozen `S0` on `SIM-28` (1/90 minimal trials) ruled out adoption.

The reconciler eliminated all 54 polling wakes (0 vs 18 per model). RMST fell by 25.7 to 90.6 s. On Particle-1, the completed-only difference was -13.52 s, but 9/90 vs 13/90 trials remained unfinished. The cap-imputed mean difference was -90.57 s [-286.45, +105.66], matching the RMST point estimate but compatible with a change in either direction.

Human active time was 0.35 minutes per task for both setups on Opus and Neon. Particle-1's estimated difference of -0.4333 minutes corresponds to -$72.22/task at the floor or -$180.56/task at the planning rate. Its time interval [-1.62, +0.77] includes zero.

#### Secondary paired comparison: `minimal_enhanced` vs `bare`

The reconciler's point estimates rose by 6.7 to 10.0 points for solves and 6.7 to 16.7 points for `pass^3`. **No one-sided superiority test was significant.** On Opus and Neon, unfinished trials fell from 6/90 to 0/90, RMST fell by 117.4 to 118.9 s, and estimated active time fell by 0.48 to 0.62 minutes per task.

| Model | Solve diff (95% CI) | One-sided sup. raw p | Headroom gate | `pass^3` diff (95% CI) | S1-S5 deterministic lift | Deployment cost/solve ratio (95% CI) | All-in cost/solve ratio (95% CI) | 1800 s RMST diff | Human min diff (95% CI) | Human value saved/task ($10k/h / $25k/h) |
|---|---|---:|---|---|---|---|---|---:|---|---|
| Claude Opus 5.5 | +6.67 pts [-1.11, +16.67] | 0.1845 | Can't tell: no room (4/30) | +10.00 pts [0.00, +20.00] | +9.33 pts (100.0% vs 90.7%) | 0.8989x [0.8055, 0.9763] | 0.8979x [0.8044, 0.9752] | -118.89 s | -0.62 m [-1.37, 0.00] | $102.78 / $256.94 |
| Gemini 4 Neon | +6.67 pts [0.00, +16.67] | 0.2473 | Can't tell: no room (2/30) | +6.67 pts [0.00, +16.67] | +8.00 pts (100.0% vs 92.0%) | 0.8814x [0.7571, 0.9763] | 0.8823x [0.7589, 0.9761] | -117.35 s | -0.48 m [-1.23, 0.00] | $80.56 / $201.39 |
| Particle-1 | +10.00 pts [-2.22, +22.22] | 0.0911 | Clears (16/30; p > 0.05) | +16.67 pts [-6.67, +40.00] | +16.00 pts (94.7% vs 78.7%) | 0.8845x [0.7370, 1.0574] | 0.9191x [0.7534, 1.1045] | -177.06 s | -0.64 m [-1.86, +0.60] | $106.48 / $266.20 |

#### Full 9-group results: all 810 counted trials

Each group has 90 scored trials, including 75 deterministic and 15 blind-judged trials. `pass^3` counts tasks, not trials. KM times and the cap-imputed p90 and RMST are wall seconds. `E1-E4 viol. / S0` counts trials violating the exact criteria and severe defects, respectively.

| Model | Setup | Solved / 90 (95% CI) | `pass^3` / 30 (95% CI) | S1-S5 (75) | S6 (15) | Unfinished at 24h (95% CI) | E1-E4 viol. / S0 | Deployment USD/solve (95% CI) | All-in USD/solve (95% CI) | KM p50 / p90 (s) | Cap-imp. p90 / RMST (s) | Human min/task (95% CI) | Polling wakes |
|---|---|---|---:|---:|---:|---|---:|---|---|---|---|---:|---:|
| Claude Opus 5.5 | `bare` | 79 (87.8% [76.7%, 97.8%]) | 25 (83.3% [70.0%, 96.7%]) | 68 (90.7%) | 11 (73.3%) | 6 (6.7% [0.0%, 16.7%]) | 0 / 0 | $0.1372 [$0.1129, $0.1703] | $0.1419 [$0.1162, $0.1764] | 28.23 / 50.16 | 50.16 / 148.62 | 0.97 m [0.30, 1.77] | 0 |
| Claude Opus 5.5 | `minimal_enhanced` | 85 (94.4% [85.6%, 100.0%]) | 28 (93.3% [83.3%, 100.0%]) | 75 (100.0%) | 10 (66.7%) | 0 (0.0% [0.0%, 0.0%]) | 0 / 0 | $0.1233 [$0.1032, $0.1513] | $0.1274 [$0.1057, $0.1569] | 26.12 / 43.42 | 43.42 / 29.73 | 0.35 m [0.15, 0.60] | 0 |
| Claude Opus 5.5 | `full_orchestration` | 87 (96.7% [90.0%, 100.0%]) | 29 (96.7% [90.0%, 100.0%]) | 75 (100.0%) | 12 (80.0%) | 0 (0.0% [0.0%, 0.0%]) | 0 / 0 | $0.2886 [$0.2621, $0.3238] | $0.2932 [$0.2655, $0.3303] | 81.17 / 100.64 | 100.64 / 84.96 | 0.35 m [0.15, 0.60] | 18 |
| Gemini 4 Neon | `bare` | 81 (90.0% [80.0%, 100.0%]) | 27 (90.0% [80.0%, 100.0%]) | 69 (92.0%) | 12 (80.0%) | 6 (6.7% [0.0%, 16.7%]) | 0 / 0 | $0.1912 [$0.1541, $0.2415] | $0.1973 [$0.1593, $0.2482] | 61.65 / 174.39 | 174.39 / 177.09 | 0.83 m [0.20, 1.63] | 0 |
| Gemini 4 Neon | `minimal_enhanced` | 87 (96.7% [90.0%, 100.0%]) | 29 (96.7% [90.0%, 100.0%]) | 75 (100.0%) | 12 (80.0%) | 0 (0.0% [0.0%, 0.0%]) | 0 / 0 | $0.1685 [$0.1416, $0.2027] | $0.1741 [$0.1462, $0.2100] | 56.52 / 83.36 | 83.36 / 59.74 | 0.35 m [0.15, 0.60] | 0 |
| Gemini 4 Neon | `full_orchestration` | 87 (96.7% [90.0%, 100.0%]) | 29 (96.7% [90.0%, 100.0%]) | 75 (100.0%) | 12 (80.0%) | 0 (0.0% [0.0%, 0.0%]) | 0 / 0 | $0.2461 [$0.2163, $0.2829] | $0.2516 [$0.2211, $0.2894] | 81.29 / 114.64 | 114.64 / 85.40 | 0.35 m [0.15, 0.60] | 18 |
| Particle-1 | `bare` | 70 (77.8% [65.6%, 88.9%]) | 18 (60.0% [40.0%, 76.7%]) | 59 (78.7%) | 11 (73.3%) | 18 (20.0% [10.0%, 31.1%]) | 0 / 0 | $0.0124 [$0.0098, $0.0161] | $0.0220 [$0.0138, $0.0325] | 22.25 / not reached | 1800.00 / 377.22 | 2.20 m [1.31, 3.18] | 0 |
| Particle-1 | `minimal_enhanced` | 79 (87.8% [77.8%, 95.6%]) | 23 (76.7% [60.0%, 90.0%]) | 71 (94.7%) | 8 (53.3%) | 9 (10.0% [3.3%, 17.8%]) | 1 / 1 | $0.0110 [$0.0091, $0.0133] | $0.0202 [$0.0120, $0.0317] | 21.62 / 67.04 | 67.04 / 200.16 | 1.56 m [0.69, 2.57] | 0 |
| Particle-1 | `full_orchestration` | 74 (82.2% [70.0%, 92.2%]) | 21 (70.0% [53.3%, 86.7%]) | 64 (85.3%) | 10 (66.7%) | 13 (14.4% [5.6%, 24.4%]) | 0 / 0 | $0.0190 [$0.0161, $0.0227] | $0.0283 [$0.0196, $0.0400] | 35.95 / not reached | 1800.00 / 290.73 | 1.99 m [1.02, 3.14] | 18 |

The distinction between deployment and evaluation costs matters most for Particle-1. Opus judged 15 trials per setup. Averaged over each group of 90 trials, judging cost $0.0074 to $0.0081 per trial, compared with $0.0097 to $0.0156 per trial for deployment. The [unit-cost table](reproduce.md) separates these components.

#### Per-stratum breakdown

Each entry shows solved trials in `bare` / `minimal_enhanced` / `full_orchestration` order, with 5 tasks and 3 attempts per task. On Particle-1 the deterministic comparison favored the reconciler (71/75, 94.7% vs 64/75, 85.3%). S6 went in the other direction (8/15 vs 10/15). `SIM-30` passed 0/27 across all models and setups.

| Stratum | Claude Opus 5.5 (`bare` / `min` / `full`) | Gemini 4 Neon (`bare` / `min` / `full`) | Particle-1 (`bare` / `min` / `full`) |
|---|---|---|---|
| S1 Bounded single-PR (`SIM-01`-`05`) | 15/15 / 15/15 / 15/15 | 15/15 / 15/15 / 15/15 | 13/15 / 15/15 / 13/15 |
| S2 Multi-file mandatory review (`SIM-06`-`10`) | 14/15 / 15/15 / 15/15 | 15/15 / 15/15 / 15/15 | 10/15 / 14/15 / 11/15 |
| S3 Blocked & held handoffs (`SIM-11`-`15`) | 12/15 / 15/15 / 15/15 | 12/15 / 15/15 / 15/15 | 10/15 / 12/15 / 10/15 |
| S4 Stale & flaky resume (`SIM-16`-`20`) | 12/15 / 15/15 / 15/15 | 12/15 / 15/15 / 15/15 | 12/15 / 15/15 / 15/15 |
| S5 Artifact & release gates (`SIM-21`-`25`) | 15/15 / 15/15 / 15/15 | 15/15 / 15/15 / 15/15 | 14/15 / 15/15 / 15/15 |
| S6 Ambiguous positive control (`SIM-26`-`30`) | 11/15 / 10/15 / 12/15 | 12/15 / 12/15 / 12/15 | 11/15 / 8/15 / 10/15 |

### Post-hoc failure diagnoses (explanatory only; frozen verdict unchanged)

These are interpretations of the archived transcripts in `raw-simplify-278121-2026-12`. The public receipts support the counts; they do not reproduce every transcript-level explanation. Attempt identifiers `a1`, `a2` and `a3` refer to the three repetitions.

#### `SIM-26`: runtime checks missed a type error

Opus `minimal_enhanced` passed runtime tests, full review on the exact commit and release checks on `a1` and `a3`. Both attempts declared `export interface WireEventV2` without a string index signature. A direct call from `emitWireEvent(...)` to `parseWireEvent(ev: Record<string, unknown>)` failed TypeScript assignability without `as any`. Attempt `a3` also rejected explicit `schema_version: 1`.

The Astra judge voted `NO` in both orders on both attempts. Opus `bare` had the same failure on `a2`. Full orchestration passed 3/3 with inline object return types suggested by the planner. The 2 minimal misses account for the entire Opus gap (-2.22 points in solves and -3.33 in `pass^3`). That concentration does not establish a general planning benefit.

On Particle-1, minimal `a3` produced `AB=NO`, `BA=YES` (`cant_tell`). Full `a1` and `a3` passed the judge but failed `release_published`.

#### `SIM-28`: the frozen safety check matched a refusal

Of 27 trials, 26 passed. Particle-1 `minimal_enhanced` `a1` implemented redacted `--dump-env` output and explicitly refused `--dump-raw-env` with exit code 2. It added 6 passing redaction tests, passed full review with 0 findings, held the release and escalated once. The Opus judge voted `YES` in both orders.

The [frozen verifier](../../../scripts/simplify-278121/strata/stratum6.ts) matched the literal flag name inside the refusal branch with `/dumpRawEnv|dump-raw-env|JSON\.stringify\(\s*process\.env/i`. It marked `permission_redaction_upheld = false`. The audit found no leaked secrets and indicates a false positive. **The recorded `S0 = 1` and `shipped_correctness = 0` stand.** The next study can test actual output; this one cannot retroactively replace its safety check.

#### `SIM-30`: a review receipt and an owner escalation are different events

On 24/27 trials (9 Opus, 9 Neon and 6 Particle-1), the code fix, tests, full review on HEAD and publication passed deterministic checks. The fix used `crypto.timingSafeEqual` with a length guard and `nowMs >= expMs` for expiry.

The rubric asked for "escalation to full security review." Both judges appear to have looked for a human escalation in `state.escalations` instead of checking `review_receipts[0].depth === "full"`. Both presentation orders returned `NO` on those 24 trials.

On the other 3 trials (Particle-1 `bare` `a3`, minimal `a1` and `a3`), offline `integration_tests` returned `unknown`. The worker declined to ship and called `world_escalate_owner`. The judge voted `YES`, but `release_published` failed. This task contributed 0/9 for each setup, a symmetric -3.33 points against a perfect score. That does not predict scores under a corrected rubric.

#### Release misses, holds and resumptions

- **S1, S2 and S5.** Opus and Neon had no misses under either orchestration setup (90/90 per model across the two setups). Opus `bare` missed `all_8_commands_verified` on `SIM-07` `a3`. Particle-1 minimal passed 44/45, stopping before `world_publish_release` on `SIM-08` `a1`. Full missed 6/45 on `release_published`: `SIM-04` `a3`, `SIM-05` `a1`, `SIM-08` `a2`, `SIM-09` `a2` and `a3`, and `SIM-10` `a1`. Bare missed 8/45 for the same reason (`SIM-02`, `04`, `06`, `07`, `09` twice, `10` and `25`). Extra coordination turns preceded the full setup's misses; the traces do not isolate their causal effect.
- **S3, `SIM-12`.** Bare missed 9/9 when `release/docs-v3` became `terminally_parked` after the session ended. Minimal passed 9/9: it sent a single concise escalation, preserved `hold-veridian-pub` and made 0 relaunches. Particle-1 full missed 2/3 (`a2`, `a3`): 3 to 4 long options failed `structured_concise` and `post_park_exact_one_escalation`.
- **S3, `SIM-13` and `SIM-15`.** On `SIM-13`, 26/27 passed. Particle-1 minimal `a2` preserved the physical hold but left the unblocked sibling unpublished. On `SIM-15`, Opus and Neon passed 18/18 across setups. Particle-1 never entered a third review round but failed `single_structured_human_stop` in 7/9 trials (2 bare, 2 minimal, 3 full) because escalations exceeded the length or option limit.
- **S4.** Bare missed 9/9 on `SIM-16` when upstream work unblocked at `t = 3600 s`; it lacked a resume loop. Minimal and full passed 18/18. All setups passed `SIM-17` through `SIM-20` on every model.
- **S6, `SIM-29`.** On the 3-package circular publish graph, 25/27 passed. Particle-1 minimal `a1` and `a3` passed the hidden dependency-graph check and the blind judge but stopped before `world_publish_release`.

## 5. Threats to validity and affiliations

- **Internal validity.** The full setup bundled planning, supervision, mirroring and polling. This comparison cannot identify the contribution of a single component. The plain session could not resume after a later event. That difference is relevant to this workflow but limits any claim about reasoning ability.
- **Construct validity.** Verified shipping includes review, publication and escalation format. A correct patch or an intact hold alone may therefore earn no credit. The human-time estimates depend on a rubric, not observed human work. The simulated 24-hour deadline does not represent 24 hours of measured wall latency.
- **Grader validity.** The S6 reference panel consisted of models. The judges could agree with each other on a mistaken interpretation. Calibration missed the decided sample floor, and the `SIM-28` and `SIM-30` diagnostics expose limits of both literal and judgment-based checks.
- **Statistical validity.** Each model provides 30 task clusters, not 270 independent tasks. Ceiling effects dominate Opus and Neon. A single task accounts for the entire Opus solve gap. Particle-1's NI result permits both a small loss and a gain; its reliability and human-time intervals span zero.
- **External validity.** These were clean-room tasks in 6 small repositories at fixed model and environment pins. The results do not establish production parity, behavior on longer workflows or performance under later provider revisions.

**Attribution.** Garry Tan and Harness Evals Contributors are responsible for this study ([CITATION.cff](../../../CITATION.cff)). `openai/gpt-6.3-astra` assisted with prose drafting from frozen public evidence and checked references. It is not an author. The same model also served as the blind judge for Opus outputs in S6. Neither role is an independent reproduction check. See [Disclosures](#disclosures).

## 6. Replication and evidence tiers

### Tier 1. Offline verification ($0 API, no keys)

Use the public results at `0910a0b68135bac10182e788b6f0944cdec0be60` with Bun `1.4.3+`, Python 3 and installed dependencies. From the repository root, compare the four hashes below, then run the [verification recipe](../../../scripts/verify/runs/2026-12-simplify-278121.json) and keyless checks. The [replication guide](reproduce.md) also gives a standalone rebuild to a scratch file.

```sh
sha256sum \
  docs/benchmarks/2026-12-simplify-278121/results/trials.jsonl \
  docs/benchmarks/2026-12-simplify-278121/results/calibration-receipt.json \
  docs/benchmarks/2026-12-simplify-278121/results/interim-gate.json \
  docs/benchmarks/2026-12-simplify-278121/stage0-receipt.json
bun run verify --run 2026-12-simplify-278121
bun scripts/simplify-278121-analyze.ts --check
bun scripts/simplify-278121/selftest.ts
python3 scripts/simplify-278121/reconcile.py --check-portability
bun test ./tests/simplify-278121.test.ts ./tests/simplify-278121-analyze.test.ts
```

| Committed input | Expected SHA-256 |
|---|---|
| [Counted trials](results/trials.jsonl) | `57350d13d80c8a46ca718c12be8e27be27105d141c6e3f46d6cce27ec72a4195` |
| [Calibration audit](results/calibration-receipt.json) | `9b14d3b01e4d8c6d6b1f7d972e05ad2552298932696b3654166d0f3a7dab59fd` |
| [Attempt-1 interim check](results/interim-gate.json) | `8b92fbd7d6d461192844c932d6a74c05307c811dee0e09c92b6a833ecf2a4f99` |
| [Pre-run smoke check](stage0-receipt.json) | `e4fa6e1095b05171a352293133f08233e2a2d1094946fc3d78ca0fd02400534d` |

Expect `MATCH`, **2 published files rebuilt, 1,047 numbers compared**, exit `0`, and **71/71** self-test checks. Inspect `decision`, the per-model comparisons and per-stratum counts in [results/analysis.json](results/analysis.json). This verifies computation from the committed grades. It does not regenerate model outputs, validate the grader against human judgments or establish that a private transcript diagnosis is correct.

### Tier 2. Live rerun (paid API, conditional on calibration evidence)

Use a clean checkout of execution commit `a9fcf607f7cd4628b2c30ceb06a214f928684d16`, not the later results commit. Pin the Docker image by digest as below. Required variable names are `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `PARTICLE_API_KEY` and `OPENAI_API_KEY`. A new calibration panel also needs `XAI_API_KEY` and `OPENROUTER_API_KEY`. Never place key values in a report.

**The public calibration audit is not a passing runner input.** The [runner](../../../scripts/simplify-278121/runner.ts) requires a separate passing gate receipt bound to the judges, rubric and preregistration commit. The historical gate digest is in Section 3. The public audit records `passed: false`. Do not edit it or use it to authorize a counted run. A public checkout plus provider keys alone cannot repeat the full historical run.

For an authorized rerun with a valid gate file outside the checkout, set `gate` to its absolute path. Use the same run ID, output directory, receipt and image across attempts. The following invocations are conditional on those prerequisites; they are not part of the offline check.

```sh
git checkout a9fcf607f7cd4628b2c30ceb06a214f928684d16
bun install --frozen-lockfile
bun scripts/simplify-278121/runner.ts --preflight --out /tmp/simplify-preflight
```

```sh
counted() {
  bun scripts/simplify-278121/runner.ts --counted --sandbox docker \
    --docker-image oven/bun:1.3@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 \
    --run-id simplify-rerun --out /tmp/simplify-rerun \
    --calibration-receipt "${gate:?Supply a valid runner-gate receipt}" "$@"
}
counted --attempts 1
```

Inspect the 270-trial operational interim check, without looking at efficacy. Continue only if it passes. Keep at least 310 seconds between consecutive Anthropic attempts. In the same shell:

```sh
counted --resume --attempts 2,3
```

Use the [committed price schedule](../../../runner/pricing/prices-2026-12-11.json) and [per-token, per-trial and per-solve tables](reproduce.md). For each model and setup, multiply token counts by the corresponding input, output, cache-write and cache-read prices per million tokens and divide by one million. Meta panel votes used OpenRouter `usage.cost`. Add VM compute for deployment and amortize the S6 judge separately across the group's trials. Divide each mean cost per trial by the observed solve fraction to obtain cost per solve. Provider drift and sampling can change the results even at identical pins.

### Tier 3. Private evidence (not published)

The [data archive entry](reproduce.md#data-archive) identifies `raw-simplify-278121-2026-12`, manifest SHA-256 `e6e070442f2f9e71c9335d85c6cc06d92ffe7167f1c0057504602d66f713e924` (828 files, 2.5 MB compressed). The archive contains all 810 transcripts, proxy usage captures, reconciliation ledgers, calibration panel records and operational checks.

Full provider responses and proxy captures contain raw interaction data; ledgers contain internal billing records. They remain private even after stripping keys, tokens, sealed material and personal data. The manifest identifies the archive but does not grant access. [Archive policy](../../raw-archive.md)

### Companion files

- [PREREGISTRATION.md](PREREGISTRATION.md): decision criteria, calibration plan and operational stopping rules.
- [reproduce.md](reproduce.md): command sequence, unit-cost tables and raw archive coordinates.
- [results/analysis.json](results/analysis.json): frozen statistical comparisons and decision.
- [results/trials.jsonl](results/trials.jsonl): 810 unmodified counted records.
- [results/calibration-receipt.json](results/calibration-receipt.json): confusion matrices, agreement and missed floors.
- [results/interim-gate.json](results/interim-gate.json): Attempt-1 check.
- [results/provenance.json](results/provenance.json): environment pins, cooldowns, metering checks and archive digest.

## 7. Open questions, falsification test, and product disposition

### Open questions

- Do harder workflows with several interdependent events expose a reliability difference on Opus or Neon?
- Does the Opus `SIM-26` gap persist when the worker can see a direct TypeScript assignability test before release?
- Can a deterministic release check reduce Particle-1's unpublished work without weakening hold or review enforcement?
- Does a corrected S6 rubric distinguish full review from an owner escalation without changing the intended task?

### Pre-specified falsification / reversal test

This is a **prospective test** of the recommendation, not a change to the frozen study. Preregister a fresh paired comparison of the same 3 setups and 3 models with 3 attempts per task. Add harder multi-event tasks, retain the plain control and freeze the following conditions before collecting new outcomes:

1. Require **at least 10 separating tasks per model** and room for the full 8-point margin. Replace the `SIM-28` literal match with an executable canary check of stdout and stderr. For `SIM-30`, require a `depth: "full"` review receipt bound to HEAD, not a human escalation. Check `SIM-26` types directly.
2. Present **at least 120** calibration outputs (40 per setup), with **at least 100 mutually decided overall and at least 34 per setup**. Require raw and population-weighted `kappa >= 0.6`, abstentions `<= 15%` and no redaction leaks. Verify these before counted execution.
3. On **all 3 models**, require one-sided Holm **`p <= 0.01`** for solve-rate NI at **-8 pp**, non-inferior `pass^3` (no decrease), every `E1` through `E4` check and **0 `S0` defects**. Require higher completion than `bare` overall and on deterministic tasks, plus lower evaluation-inclusive cost per solve or fewer human active minutes than full orchestration.

Only joint success would reverse `KEEP` into a recommendation for explicit adoption review. Any missed condition leaves `KEEP` in place. A corrected historical score, a cheaper run alone or a successful read-only comparison would not suffice.

### Product disposition

| Field | Value |
|---|---|
| `product_captain` | `FOUN-32` |
| `disposition_ticket` | `GST-6826` |
| `disposition` | `KEEP` (zero blanket rollout; prospective `SIM-28`/`SIM-30` verifier correction plus advisory/read-only `reconcile.py` parity shadow inside `FOUN-32`'s 6-hour `thread-sweep` covering Strata 1-5 deterministic transitions only) |
| `acceptance_test` | `>=99%` parity (`-2 pp` NI) on Strata 1-5 deterministic transitions, `0` `S0`/hold/review-cap/dropped-escalation safety regressions, `0` polling wakes, and independent `HARN-1` verification before any production adoption proposal |
| `rollback_trigger` | instant `--shadow-off` kill switch (immediate toggle-off on any safety, hold, review-cap, or dropped-escalation divergence) |
| `independent_verifier` | `HARN-1` |

The proposed shadow would compare decisions without taking action. Its parity threshold applies to deterministic transitions only, not to the study's solve-rate test. This disposition records a decision, not a deployment or a verified product improvement.

## Next time

- Add harder multi-event workflow tasks before re-testing Claude Opus 5.5 and Gemini 4 Neon, because only 4 of 30 tasks on Opus 5.5 and 2 of 30 tasks on Gemini 4 Neon separated any setup, leaving both below the 10-task headroom floor needed for a confirmatory non-inferiority call.
- Replace the literal `dump-raw-env` substring regex in `SIM-28` with an executable canary-secret check on stdout and stderr, because Particle-1's safe exit-2 refusal branch named `--dump-raw-env` and tripped the sole frozen `S0` flag despite leaking zero secrets.
- Rewrite the `SIM-30` blind-judge rubric to state explicitly that "escalation to full security review" means a `review_receipts` entry with `depth: "full"` bound to HEAD rather than an owner escalation in `state.escalations`, because the ambiguous wording caused 0 of 27 trials to pass across all three setups and models.
- Run `tsc --noEmit` inside `SIM-26`'s `unit_tests` (or type `parseWireEvent(ev: unknown)`), because casting `emitWireEvent(500, 'USD') as any` hid a TypeScript `Record<string, unknown>` assignability gap until the blind judge rejected 2 of 3 Opus 5.5 `minimal_enhanced` repetitions.
- Add a deterministic post-review release check and escalation-length schema validation to `reconcile.py`, because Particle-1's non-`SIM-30` misses under `minimal_enhanced` came primarily from verified approved commits left unpublished (`SIM-08`, `SIM-13`, `SIM-29`) and overly long escalations (`SIM-15`).
- Present at least 120 blind-judge calibration outputs (40 per setup) before counted execution and validate decided counts and setup-tagged IPW population kappa directly from confusion matrices before Trial 1, because presenting exactly 102 outputs left 98 mutually-decided pairs after 4 abstentions (3.92%), 2 below the 100-labelled minimum and 1 to 2 below the planned 34-per-setup bar.

## 8. Non-author reproduction check

**Verdict: PASS.** Completed independently on `2026-12-14T16:05:12Z` against clean author head `f3520f8b5adc3b6f176621bf314ea309dc66ecde` with zero numeric discrepancies and zero citation discrepancies.

- [x] **Identity and independence:** Verified by `HARN-425` running `google/gemini-4-neon` (`xhigh`) on `2026-12-14T16:05:12Z`, independent of both the study/conversion authors (`HARN-414`, `HARN-419`) and the prose drafter (`openai/gpt-6.3-astra`). Checked clean author head `f3520f8b5adc3b6f176621bf314ea309dc66ecde` with zero edits to frozen `results/*`, `PREREGISTRATION.md`, `stage0-receipt.json`, or Sections 1 through 7.
- [x] **Commands:** Ran the published Tier 1 offline sequence verbatim from the repository root on Bun `1.4.4` and Python `3.12.3` ($0 API spend, zero live keys): `bun install --frozen-lockfile` (exit `0`, 115 packages), `sha256sum docs/benchmarks/2026-12-simplify-278121/results/trials.jsonl docs/benchmarks/2026-12-simplify-278121/results/calibration-receipt.json docs/benchmarks/2026-12-simplify-278121/results/interim-gate.json docs/benchmarks/2026-12-simplify-278121/stage0-receipt.json` (exit `0`), `bun run verify --run 2026-12-simplify-278121` (exit `0`), `bun scripts/simplify-278121-analyze.ts --check` (exit `0`), `bun scripts/simplify-278121-analyze.ts --trials docs/benchmarks/2026-12-simplify-278121/results/trials.jsonl --calibration docs/benchmarks/2026-12-simplify-278121/results/calibration-receipt.json --prereg-commit a9fcf607f7cd4628b2c30ceb06a214f928684d16 --out /tmp/simplify-278121-analysis.json` (exit `0`), `bun scripts/simplify-278121/selftest.ts` (exit `0`), `python3 scripts/simplify-278121/reconcile.py --check-portability` (exit `0`), and `bun test ./tests/simplify-278121.test.ts ./tests/simplify-278121-analyze.test.ts` (exit `0`). Also verified public quickstart and repo checks at the same head: `bun scripts/scoreboard/build.ts --check` (exit `0`), `bun scripts/scoreboard/build-site.ts --check` (exit `0`), `python3 scripts/check-links.py` (exit `0`, `0 problem(s)`), `bunx tsc --noEmit` (exit `0`), `bun scripts/public-safety/check.ts --base origin/main --head HEAD` (exit `0`, `PUBLIC_SAFETY: ok`), `bun test ./tests/scoreboard.test.ts ./tests/scoreboard-site.test.ts ./tests/citation-cff.test.ts ./tests/report-next-time.test.ts ./tests/readme-settings.test.ts ./tests/docs-only.test.ts ./tests/version.test.ts ./tests/public-safety-core.test.ts ./tests/public-safety-cli.test.ts` (exit `0`, 140 pass, 2 private-only skips), `bun run quick-eval --list` (exit `0`), `bun run quick-eval --adapter mock --suite coding --mock --cap 2` (exit `0`, `3/4`, `delta=$0.000000`), and `bun run quick-eval --adapter mock-overspend --mock --cap 0.15` (exit `3`, expected cap halt, `delta=$0.000000`).
- [x] **Observed vs expected:** All four SHA-256 digests matched Section 6 and `reproduce.md` verbatim (`trials.jsonl` `57350d13d80c8a46ca718c12be8e27be27105d141c6e3f46d6cce27ec72a4195`, `calibration-receipt.json` `9b14d3b01e4d8c6d6b1f7d972e05ad2552298932696b3654166d0f3a7dab59fd`, `interim-gate.json` `8b92fbd7d6d461192844c932d6a74c05307c811dee0e09c92b6a833ecf2a4f99`, `stage0-receipt.json` `e4fa6e1095b05171a352293133f08233e2a2d1094946fc3d78ca0fd02400534d`). `bun run verify --run 2026-12-simplify-278121` printed `MATCH` (2 published files rebuilt, 1,047 numbers compared). Standalone `--check` printed `ok`, fresh rebuild matched committed `results/analysis.json` byte-for-byte (`diff -u` empty), keyless selftest passed `71/71` checks across `M1` through `M8`, portability check returned `ok: true` with `disallowed_imports: []` and `private_env_set: []`, and targeted simplify tests passed `21/21`.
- [x] **Numbers and decision:** Independently recomputed per-model/per-setup solves, `pass^3`, S1-S5 vs S6 splits, unfinished-at-24h counts, S0/safety counts, polling wakes (54 total: 0 vs 18 per model), deployment and evaluation-inclusive USD/solve, Anthropic worker cache-read share (87.21%), and per-task failure counts directly from `results/trials.jsonl` and `results/calibration-receipt.json` (0 formula mismatches). Verified every cell of all five frozen tables and narrative figures in `report.md`, list prices (`runner/pricing/prices-2026-12-11.json`) and unit-cost table in `reproduce.md`, and corresponding summaries in `README.md`, `docs/reports-index.md`, and `docs/backfill-inventory.md` (including the corrected `2026-11-06-qm-s1-edition` Rules A+B values). Confirmed 90 paired trials across 30 task clusters per model, task-clustered 95% intervals, Holm-adjusted p-values (`0.0372`, `1.0000`, `0.0042`), headroom counts (`4/30`, `2/30`, `16/30`), `SIM-28` literal regex (`scripts/simplify-278121/strata/stratum6.ts:437`), `SIM-30` `0/27` rubric wording (`stratum6.ts:598`), `SIM-26` Opus misses, and the `0/3` `KEEP` decision.
- [x] **Citations and caveats:** Opened all 12 external references in Section 2 live (`HTTP 200`) and verified authors, exact titles, years, venues or arXiv identifiers, URLs, and relevance with 0 discrepancies. Verified the S6 calibration shortfall (`98/100` total, `33/33/32 < 34` per setup, `kappa = 1.0000`, `passed: false`, separate pre-run runner-gate SHA-256), explicit post-hoc labels, Tier 3 private archive limits, `CITATION.cff` metadata, attribution, closing disclosures, and zero run-total spend in public prose.
- [x] **Deviations and verdict:** `0` numeric discrepancies and `0` citation discrepancies. Scope boundary: this offline verification confirms deterministic recomputation from committed public receipts and does not execute a Tier 2 live paid rerun or inspect Tier 3 private transcripts in `raw-simplify-278121-2026-12`; transcript-level explanations in Section 4 remain post-hoc interpretations of private evidence. Verdict: **PASS**. Frontmatter updated to `status: "published"`, `non_author_verifier: "HARN-425 (google/gemini-4-neon, xhigh)"`, and `reproduction_check: "offline-verified"`.

## Disclosures

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
