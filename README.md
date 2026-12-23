# harness-evals

**When the model and tasks stay fixed, how much does the harness change what an agent can solve, how reliably and safely it works, and what each success costs in time and money?** A harness supplies the model's instructions, tools, memory, access rules and scheduling. Changing any of them can change the outcome of a model evaluation.

**What this project is for:**

1. **Answer our own real decisions, and share the answers early.** When a promising model comes out, we test which jobs it suits, in which harness and at which effort level, for software work and for OpenClaw as an assistant. We publish early guidance others can reproduce and use, say how sure we are, and update it as more runs come in.
2. **Prevent lock-in.** We keep measuring whether [gstack](https://github.com/garrytan/gstack) and [gbrain](https://github.com/garrytan/gbrain) still work, and still help, when people change models or harnesses. The [switching check](docs/switching-check.md) reports those two questions separately and sends failures to the product's owner with steps to reproduce.

**[What to use now, by job](docs/recommendations.md)** · [Interactive Pareto Scoreboard](https://garrytan.github.io/g-harness-evals/) · [Research Journal](docs/research-journal/README.md) · [Versioned Reports Index](docs/reports-index.md) · [Inaugural 8-Part Study](docs/benchmarks/2026-12-simplify-278121/report.md) · [Generated Harness Rankings](docs/rankings.md)

[Report Standard](docs/report-standard.md) · [Backfill Inventory](docs/backfill-inventory.md) · [Practitioner Quickstart](docs/quickstart.md) · [Citation](CITATION.cff)

On returning coding projects, telling the agent to keep plain notes raised memory scores by more than 40 percentage points. On multi-step workflows, replacing model-driven coordination with a Python script cut cost per solve by 31.5% to 57.3%, yet **none of the 3 models met the adoption criteria**. The difference matters: a cheaper success is useful only if the agent still finishes the right work.

## Research Journal

Read plain-English, dated research notes synthesizing what each major study changed in our understanding, separating model effects from harness effects, preserving counterexamples and reversals, and linking offline $0 verification separately from paid live reruns:

- **[Research Journal Hub](docs/research-journal/README.md):** [Browse by Date](docs/research-journal/by-date.md) · [By Exact Model & Version](docs/research-journal/by-model.md) · [By Harness & Version](docs/research-journal/by-harness.md) · [By Research Question](docs/research-journal/by-question.md) · [Complete 91-Study & 15-Finding Inventory](docs/research-journal/README.md#complete-inventory--explicit-gaps-reconciliation)
- **Latest dated notes:** [2026-12-14: Cross-family stop-gate reversal on 52 tasks](docs/research-journal/2026-12-14-opus-stop-gate-52.md) (with [additive errata](docs/corrections/2026-12-16-opus-stop-gate-52/README.md)) · [2026-12-14: Orchestration simplification](docs/research-journal/2026-12-14-simplify-278121.md) · [2026-12-14: Curated LESSONS.md vs structured episode memory](docs/research-journal/2026-12-14-execution-memory.md) · [2026-12-13: OpenClaw 2026.12.10 on GPT-6.3 Astra](docs/research-journal/2026-12-13-openclaw-2026-12-10-astra.md)
- **Sister Research Journal (workflow skills & review prompts):** [garrytan/gstack-evals Research Journal](https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md) ([README overview](https://github.com/garrytan/gstack-evals#research-journal)).

## Verify in 30 seconds ($0, no API keys)

With Git, Bun `1.4.3+` and Python 3, clone the repository and install dependencies once. The verification step then runs offline.

```sh
git clone https://github.com/garrytan/g-harness-evals.git
cd g-harness-evals
bun install --frozen-lockfile
bun run verify --run 2026-12-simplify-278121
```

Expect `MATCH`: 2 published files rebuilt, **1,047 numbers compared**, exit code `0`. This checks the [analysis](docs/benchmarks/2026-12-simplify-278121/results/analysis.json) against the committed trial and calibration records. It does not repeat inference or independently validate the graders. See [checksums and replication limits](docs/benchmarks/2026-12-simplify-278121/reproduce.md).

To run the 5-minute mock smoke test or connect a custom adapter, use the [practitioner quickstart](docs/quickstart.md). Its 10 public tasks test the wiring, not benchmark performance.

## What changed outcomes

Brackets give 95% confidence intervals, clustered by task unless noted. Differences are percentage points (pp). A cost ratio below `1x` favors the first setup. Each link leads to the study's design, controls and limitations.

### Memory: what the agent sees on return

**Plain project notes.** On [24 sealed Python tasks](docs/benchmarks/2026-12-return-to-project/report.md), agents recorded decisions, failed approaches, promises and open work in `CLAUDE.md` or `AGENTS.md` plus `notes/`. The return score averages 3 memory checks. Passing all 3 is a separate, stricter outcome.

| Notes vs no added memory | Return score | Paired difference (72 pairs each) | Passed all 3 checks |
|---|---|---|---|
| Codex, GPT-6.2 Sol | 84.7% vs 41.2% | **+43.5** [+33.3, +53.7] | 57/72 vs 0/72 |
| Claude Code, Opus 5.5 | 78.7% vs 37.5% | **+41.2** [+28.2, +53.2] | 52/72 vs 3/72 |

These were secondary comparisons. The Claude Code result includes built-in auto-memory alongside the notes. Corrected on 2026-12-23: Codex `0.165.0` doesn't know GPT-6.2 Sol and ran it on generic fallback settings, so [its numbers here could be too high or too low](docs/corrections/2026-12-23/README.md). Against notes, `gbrain` session import (`v0.60.791.0`) showed no clear gain there (+0.9 pp [-7.4, +10.2], 71 pairs). In Codex it scored 57.9% vs 84.7% (-26.9 pp [-38.0, -16.7], 72 pairs) at 2.06x the cost per trial. [Notes recipe](docs/recipes/project-memory-notes.md)

**Execution memory.** In [2,700 trials on 30 sealed task clusters](docs/benchmarks/2026-12-execution-memory/report.md), a curated `LESSONS.md` file solved more tasks than keyword search at lower cost. At the largest checkpoint (100 cases), the file still fit in one read. The structured store used a cold command-line process per query. One runner error excluded a Particle-1 trial from that setup.

| Memory source | Verified solves | Solve rate | USD/solve |
|---|---:|---|---|
| `lessons-file` | 496/540 | **91.85%** [86.67%, 96.30%] | **$0.0559** [$0.0502, $0.0620] ($0.0571 including curation) |
| `simple-search` | 472/540 | 87.41% [81.67%, 92.41%] | $0.0902 [$0.0730, $0.1091] |
| `gbrain-candidate` | 446/539 | 82.75% [76.95%, 88.15%] | $0.1324 [$0.1079, $0.1592] |
| `gold-selected-evidence` (oracle) | 436/540 | 80.74% [72.78%, 87.96%] | $0.0456 [$0.0364, $0.0566] |

**Whose facts?** A [9-line owner card](docs/recipes/owner-identity-card.md) naming the owner's aliases and contact identifiers raised owner recall **+9.9 pp** [+6.0, +13.7] across Opus 5.5 harnesses using `gbrain` (42 import and chat tasks, Holm `p = 0.0010`). Claude Code drove the change: **+27.3 pp**, from 128/258 (49.6% [38.3%, 60.8%]) to 197/256 (77.0% [65.2%, 87.4%]).

Plain notes with the card misattributed 19/3,017 facts (0.63% [0.2%, 2.0%]); the study did not test notes without the card. The standalone `gbrain` importer (`v0.60.809.0`) recalled just 9/234 owner facts (3.8% [0.7%, 19.0%]) per extraction model. [Owner attribution study](docs/benchmarks/2026-12-06-owner-identity-b2/report.md)

### Context, instructions and access

**At a 64K input limit, [deterministic context folding](docs/benchmarks/2026-11-30-context-folding/report.md) reduced cost without a clear pass-rate change.** Replacing old tool results with digests and an `unfold(id)` lookup gave +0.7 pp [-3.0, +4.5] over plain OpenClaw, at 0.73x [0.66, 0.80] cost per trial and **0.72x** [0.63, 0.82] per solve (602 pairs, 76 issues). In a separate GPT-6.2 Sol comparison, an 85% warning and `context_compact` gave +7.9 pp [+0.7, +15.8] at **0.48x** [0.36, 0.62] per solve (151 pairs, 76 issues).

The planned run gave **no decision**: 16/1,440 trials never ran. These estimates include a disclosed top-up; worst-case bounds preserved the cost decisions. The two plain OpenClaw `2026.11.12` runs had 29 harness errors, 25 trials over the limit and 2 failed compactions. Neither result establishes a benefit at full context. [Folding recipe](docs/recipes/context-folding.md)

**Rule placement matters.** [Startup instructions or per-turn hooks](docs/benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) elicited the requested memory check on 29 to 30 of 30 turns on GPT-6.2 Sol. In Claude Code with Opus 5.5, startup and system instructions each reached 29/30, compared with 22/30 for the hook. The Claude Code comparison was descriptive: even without a rule the agent called memory on 14/30 turns. Codex ran on [fallback settings](docs/corrections/2026-12-23/README.md) here too. [Placement recipe](docs/recipes/rule-placement-and-hooks.md)

**Access control belongs in the tool.** With `readable_by` labels and per-person keys, [shared memory](docs/benchmarks/2026-11-21-shared-brain-access/report.md) returned out-of-scope pages in 0/330 tries: 0/228 for team bots and 0/102 for coding harnesses. Changes from open access were -53.5 pp [-63.6, -43.4] and -60.8 pp [-75.5, -45.1], respectively. The outcome was what the tool exposed, not what the agent repeated. Codex, one of the two coding harnesses, ran on [fallback settings](docs/corrections/2026-12-23/README.md).

## What failed, reversed or stayed undecided

**Faster coordination did not justify replacement.** In the [inaugural 8-part study](docs/benchmarks/2026-12-simplify-278121/report.md) (810 trials, 30 tasks), a deterministic reconciler cut median wall time by 14.3 to 55.1 seconds and eliminated 54 polling wakes. Deployment cost per solve fell to 0.4272x [0.3855, 0.4795] on Opus 5.5, 0.6847x [0.6464, 0.7305] on Neon and 0.5802x [0.4925, 0.6818] on Particle-1 (90 pairs per model).

Both orchestration setups solved 75/75 deterministic trials on each of Opus and Neon. Yet only 4/30 and 2/30 tasks distinguished setups, below the required 10. Opus also lost reliability. Particle-1 solved 71/75 vs 64/75 deterministic trials, but the frozen grader flagged a severe defect. Later inspection suggests a false positive; the score stands. Blind-judge calibration also fell short (98 decided vs 100 required). **`KEEP`: 0/3 models qualified.**

- **More layers, no more solves.** In [Ideal Harness v2](docs/benchmarks/2026-12-ideal-harness-v2/report.md) (288 trials, 18 tasks), adding notes, review and folding to `stop-gate` on Opus cost **51% more per solve** (1.51x [1.21x, 1.91x], Holm `p = 0.0020`) for 25/36 vs 26/36 solves (-2.8 pp [-13.9, +8.3]). On Neon, the full setup's +11.1 pp vs plain Pi shrank to +3.1 pp [-12.5, +21.9] on 16 tasks after excluding safety-blocked pairs. Keep plain Pi `1.5.0`.
- **Stacking `gstack` and `gbrain`.** Two runner bugs truncated 104/150 runs, and the [sequential-ticket study](docs/benchmarks/2026-12-always-on-engineer/report.md) stopped at the 15-window interim check. Across 14 paired windows per model (hierarchical bootstrap), the combination vs plain gave +1.0 pp [-5.9, +8.7] at 3.04x [2.18, 3.89] cost per solve on Claude Code with Opus 5.5 and -4.1 pp [-10.4, +1.4] at 3.87x [3.23, 4.82] on Codex with GPT-6.2 Sol. These windows cannot establish performance over complete weeks.
- **Installation did not ensure use.** Unprompted skill opens: [Claude Code](docs/benchmarks/2026-11-20-h10-rule-placement-rerun/report.md) 0/30 turns, [Hermes Agent](docs/benchmarks/2026-11-26-gstack-cheap-model/report.md) 0/451 captured trials. On day 8, Claude Code opened [`/context-restore`](docs/benchmarks/2026-12-return-to-project/report.md) in 0/24 trials without a startup trigger vs 68/72 with one. Opening a skill and following a rule are distinct outcomes.
- **A better catch rate, an inconclusive review study.** Telling Claude Code with Opus 5.5 to run `/review` raised catches from 22.0% to 35.5% on 141 bug PRs (+13.5 pp [+8.6, +18.5], clustered by 83 repositories, Holm `p = 0.00030`). But [25/48 supposedly clean controls contained proven bugs](docs/benchmarks/2026-12-review-proven-bugs/report.md), leaving 23 for a false-alarm check requiring 40.

## Harness rankings

Compare pass rate with metered cost per solve on the [Interactive Pareto Scoreboard](https://garrytan.github.io/g-harness-evals/). [Generated tables](docs/rankings.md) compare plain installs on the same model by paired cost per solve, with a pass-rate non-inferiority guard on first place. [Full run metrics](docs/scoreboard.md) and [separate add-on results](docs/rankings.md#gstack-and-gbrain) come from committed records, not hand-written rankings.

### Why hold the model fixed?

The following coding comparisons use 52 public Terminal-Bench 2.1 development tasks. Pass rates average over tasks; paired differences use shared scored observations. They need not equal differences between rounded overall rates.

- **[Claude Opus 5.5 and GPT-6.1 Sol](docs/benchmarks/2026-11-07-frontier-harness/report.md).** In November, 5/6 third-party setups met a 15-point margin against the model provider's harness. OpenClaw on Opus was inconclusive against Claude Code: -11.5 pp [-21.2, -2.9], Holm `p = 0.072`. We first published it as behind, and [corrected it on 2026-12-22](docs/corrections/2026-12-22/README.md). On the 51 tasks shared with Pi, [corrected cost ratios](docs/rankings.md) reached 1.42x [1.03x, 1.98x] for Hermes Agent on Opus and 2.18x [1.79x, 2.68x] for OpenClaw on Sol.
- **[Gemini 4 Neon](docs/benchmarks/2026-12-gemini-neon-scoreboard/report.md).** Across 416 scheduled trials, Pi cost $1.16/solve vs Gemini CLI's $1.46 (0.79x [0.71x, 0.89x]). Pass rates were 74.0% [63.5%, 84.6%] and 76.9% [65.4%, 87.5%] on 103 and 101 scored tries, respectively. Gemini CLI had 2 cap stops.
- **[GPT-6.3 Astra, December 12](docs/benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md).** Corrected on 2026-12-23: Codex `0.165.0` doesn't know this model and ran it on generic fallback settings, so its numbers here and below could be too high or too low, and [we've withdrawn the advice to use Codex for it](docs/corrections/2026-12-23/README.md). In 780 trials, Codex scored 87.8% [79.5%, 94.9%] at $0.76/solve (155 scored tries). Paired gaps vs Codex were -10.9 pp [-17.3, -5.1] for Pi, -11.5 [-19.9, -4.5] for Hermes Agent, -14.7 [-23.5, -6.5] for OpenClaw (51 shared tasks) and an inconclusive -7.1 [-15.4, +0.6] for QM. On 4 tasks, 40/60 attempts produced in-text refusals despite HTTP 200 status. All 40 occurred outside Codex and contributed to the gaps.
- **[Astra, December 13](docs/benchmarks/2026-12-openclaw-2026-12-10-astra/report.md).** On those same 4 tasks, the 468-trial refresh found 8/12 such refusals on Codex, up from 0/12. Codex, on the same fallback settings, scored 79.5% [68.6%, 89.7%] and $0.84/solve (156 scored tries). OpenClaw `2026.12.10` avoided the earlier memory and daemon failures (0 out-of-memory kills; 76.3% [65.4%, 86.5%], $0.88, 156 tries). QM `main@cca4ad07` had the highest point estimate and shortest median time (80.1% [69.9%, 89.7%], $0.95, 153 tries, 165.7 s). Cost intervals overlapped. On the frozen 47-task ordinary coding subset, Codex and QM each scored 85.8%, OpenClaw 82.3%.

On [20 multi-user tasks](findings/harness-cost/README.md) (560 trials), no tested pair separated on pass rate; 14 tasks scored identically across setups. OpenClaw on Opus cost about twice as much per solve as the other Opus harnesses ([corrected estimates](docs/rankings.md): $0.40 [$0.30, $0.53] vs $0.18 to $0.23). A separate breakdown attributed about 81% of the per-trial gap with Claude Code to cache writes on repeated context.

## How to interpret the evidence

The [methodology](docs/methodology.md) pairs setups on the same tasks, specifies decisions before counted trials and grades changes in the world and evaluator-owned event logs. An agent's statement that it finished is not a pass. `pass^k` requires success on every try; `pass@k` requires at least one. Neither is the average per-trial solve rate.

Repeated attempts on one task are not independent tasks. Reports show denominators, clustered uncertainty, multiplicity adjustments and how many tasks could distinguish the setups. A ceiling is not evidence of equivalence. Provider safety stops count as failures and exceeded 5% on several coding runs; inspect them separately.

Terminal-Bench 2.1 and v0.3 development tasks were visible during development. Confirmatory claims require isolated runs on [sealed held-out tasks](docs/sealed-custody.md). Public records support recomputation; [raw archives](docs/raw-archive.md) and sealed inputs are not public by default. The [backfill inventory](docs/backfill-inventory.md) distinguishes historical reports from studies using the [eight-part standard](docs/report-standard.md).

## Documentation map

- **Research:** [Research journal](docs/research-journal/README.md), [versioned reports](docs/reports-index.md), [findings](findings/README.md), [report template](docs/report-template.md), [glossary](docs/glossary.md) and <a id="corrections"></a>[docs/corrections.md](docs/corrections.md).
- **What to use now:** [Model, harness and effort level by job](docs/recommendations.md), with a fallback and how sure we are.
- **When a new model comes out:** [The path to an early, checked release](docs/new-model.md).
- **Switching models or harnesses:** [The switching check](docs/switching-check.md) for gstack and gbrain.
- **Replication:** [Offline verification](docs/verify.md), [container replication](docs/replicate.md) and [adapter contract](docs/test-your-harness.md).
- **Harness design:** [Copy-paste recipes](docs/recipes/README.md), [harness anatomy](docs/harness-anatomy/README.md), [teardowns](docs/harness-anatomy/teardowns.md) and [Ideal Harness](docs/harness-anatomy/ideal-harness.md).
- **Contributing:** [Checks and contribution policy](CONTRIBUTING.md).

## How to cite

Use [CITATION.cff](CITATION.cff) for the MIT-licensed software. For an empirical result, also identify the study and frozen commit from the [reports index](docs/reports-index.md).

```bibtex
@software{gharnessevals,
  author = {Tan, Garry and {Harness Evals Contributors}},
  title = {{g-harness-evals}: Controlled Empirical Benchmarks of {AI} Agent Harnesses},
  year = {2026},
  url = {https://github.com/garrytan/g-harness-evals},
  license = {MIT}
}
```

Garry Tan and Harness Evals Contributors are responsible for this work. `openai/gpt-6.3-astra` assisted with drafting this overview from frozen public evidence, not as an author.

## Disclosures

gstack is Garry Tan's own project.

gbrain is Garry Tan's own project.

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
