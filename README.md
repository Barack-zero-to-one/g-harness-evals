# harness-evals

A harness is the tools, instructions, and memory wrapped around an AI model (for example Claude Code, Codex, OpenClaw, Hermes Agent, Pi, Gemini CLI, and QM). `harness-evals` holds the model and tasks fixed, grades real world state and event logs rather than model replies, and publishes 95% clustered confidence intervals, sample sizes, and reproducible receipts for every comparison.

**[Interactive Pareto Scoreboard](https://garrytan.github.io/g-harness-evals/)** · **[Generated Harness Rankings](docs/rankings.md)** · **[Copy-Paste Recipes](docs/recipes/README.md)** · **[Harness Teardowns](docs/harness-anatomy/teardowns.md)** · **[Ideal Harness](docs/harness-anatomy/ideal-harness.md)**

Every ranked harness is a plain install with no `gstack` and no `gbrain` added. `gstack` and `gbrain` (Garry Tan's own projects) are evaluated separately in [docs/rankings.md](docs/rankings.md#gstack-and-gbrain); affiliations for QM, Hermes Agent, OpenClaw, OpenAI, and Particle are disclosed [below](#disclosures).

## Top 3 verified findings

1. **Keep plain project notes in the repo to lift returning coding agents by over 40 points.** Recording dated decisions, failed attempts, promises, and open work in `CLAUDE.md` or `AGENTS.md` plus `notes/` raised returning-session return scores (average share of 3 project-memory checks passed) by **+43.5 points** `[+33.3, +53.7]` in Codex with GPT-6.2 Sol (`84.7%` vs `41.2%`, `n = 72` pairs; full-pass trials `57/72` vs `0/72`) and **+41.2 points** `[+28.2, +53.2]` in Claude Code with Opus 5.5 (`78.7%` vs `37.5%`, `n = 72` pairs, alongside Claude Code's built-in auto-memory; full-pass trials `52/72` vs `3/72`) ([report](docs/benchmarks/2026-12-return-to-project/report.md), [recipe](docs/recipes/project-memory-notes.md)).
2. **Add a 9-line owner identity card to lift owner recall.** Listing the owner's aliases, emails, phones, and chat handles in the agent's instructions raised owner fact recall by **+9.9 points** `[+6.0, +13.7]` pooled across Opus 5.5 setups (`p = 0.0010`), led by **+27.3 points** on Claude Code (`49.6%` to `77.0%`). Plain markdown notes with the card had an observed **0.63%** `[0.2%, 2.0%]` false-owner rate (`19/3,017`, with no tested comparison against a no-card notes setup) ([report](docs/benchmarks/2026-12-06-owner-identity-b2/report.md), [recipe](docs/recipes/owner-identity-card.md)).
3. **Fold old tool outputs deterministically to cut coding spend by 27% at flat pass rate.** In the disclosed 16-trial top-up analysis (the original planned run gave no decision because 16 of 1,440 trials never ran; worst-case bounds give the same decisions), replacing old tool results with short digests plus `unfold(id)` held pass rate flat (`+0.7` points `[-3.0, +4.5]`, `n = 602` pairs across 76 GitHub issues at a 64K input cap) at **0.73x** `[0.66, 0.80]` spend per trial and **0.72x** `[0.63, 0.82]` cost per solve. On GPT-6.2 Sol, adding an 85% budget warning and `context_compact` cut cost per solve to **0.48x** `[0.36, 0.62]` ([report](docs/benchmarks/2026-11-30-context-folding/report.md), [recipe](docs/recipes/context-folding.md)).

Additional takeaways backed by committed receipts:

- **With the model fixed, plain harnesses can differ sharply on cost per solve and, on some models, on pass rate too.** On 52 Terminal-Bench 2.1 coding tasks in our November Opus 5.5 and GPT-6.1 Sol run, 5 of 6 third-party setups passed within 15 points of the model's own harness (OpenClaw on Opus fell behind Claude Code, though that call is fragile to outage and refusal rules), while corrected cost per solved task ran up to `1.46x` `[1.05x, 2.02x]` on Opus 5.5 (Hermes Agent vs Pi) and up to `2.18x` `[1.79x, 2.68x]` on GPT-6.1 Sol (OpenClaw vs Pi) ([rankings](docs/rankings.md), [November coding report](docs/benchmarks/2026-11-07-frontier-harness/report.md)). On the same 52 tasks with GPT-6.3 Astra, however, 3 of 4 third-party harnesses fell clearly behind OpenAI's own Codex on pass rate (Pi `-10.9`, Hermes Agent `-11.5`, OpenClaw `-14.7` points; QM `-7.1` inconclusive), driven partly by 40 silent HTTP 200 in-text refusals on four bioinformatics and cryptanalysis tasks that occurred exclusively in third-party harnesses ([GPT-6.3 Astra report](docs/benchmarks/2026-12-gpt-6.3-astra-scoreboard/report.md)); a December 13 three-harness refresh kept Codex (`79.5%`, `$0.84/solve` metered, cost ranges overlap with both challengers) as the recommended GPT-6.3 Astra harness while OpenClaw `2026.12.10` (`76.3%`, `$0.88`, 0 OOM kills) avoided its earlier memory and daemon failures, QM `main@cca4ad07` (`80.1%`, `$0.95`) posted the highest point estimate and ran fastest, and silent HTTP 200 refusals appeared on Codex too (8 silent refusals vs 0 on December 12; Codex `85.8%`, QM `85.8%`, OpenClaw `82.3%` on the frozen 47-task ordinary coding slice) ([GPT-6.3 Astra refresh report](docs/benchmarks/2026-12-openclaw-2026-12-10-astra/report.md)). On 20 multi-user tasks, we could not distinguish pass rates in any tested pair, while OpenClaw on Opus 5.5 cost about twice as much per solved task as the other Opus harnesses, mostly from cache writes on re-sent context ([multi-user cost breakdown](findings/harness-cost/README.md)).
- **Wire must-follow rules, access scopes, and review triggers directly.** Rules placed in startup files or per-turn hooks were followed on `29-30/30` turns on GPT-6.2 Sol (`29/30` startup/system and `22/30` hook on Claude Code); `readable_by` labels plus per-person keys cut shared-brain leaks to `0/228` on team bots and `0/102` on coding harnesses (`0/330` combined); telling Claude Code to run `/review` lifted proven-bug catches **+13.5 points** `[+8.6, +18.5]` on Opus 5.5 across 141 merged PRs (overall planned verdict inconclusive because 25/48 clean control PRs also held bugs) ([rule-placement rerun](docs/benchmarks/2026-11-20-h10-rule-placement-rerun/report.md), [shared-brain report](docs/benchmarks/2026-11-21-shared-brain-access/report.md), [review report](docs/benchmarks/2026-12-review-proven-bugs/report.md), [recipe](docs/recipes/rule-placement-and-hooks.md)).

## Harness rankings

Browse model-by-model pass rate vs cost per solved task on the **[Interactive Pareto Scoreboard](https://garrytan.github.io/g-harness-evals/)**, or inspect all computed ranking tables across published runs in **[docs/rankings.md](docs/rankings.md)**, full run metrics in **[docs/scoreboard.md](docs/scoreboard.md)**, and the full report catalog in **[docs/reports-index.md](docs/reports-index.md)**.

Every ranking table is generated deterministically by `scripts/scoreboard/build.ts` from committed trial receipts, ranking plain harnesses on the same model by paired cost per solved task with a pass-rate non-inferiority guard on rank 1. Hand-written `Rank` tables in `README.md` or outside the generated markers in `docs/rankings.md` are rejected by CI.

## Quickstart: test a harness in under 5 minutes

**Prerequisites:** `git`, [Bun](https://bun.sh/) `1.4.3+`, and `python3` (for link checks and Python verification recipes). No API keys are needed for keyless verification or local `--mock` runs. Live `quick-eval` runs support `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY` (selected via `--model <provider:model>`, default `anthropic:claude-opus-5-5`) and enforce a hard `--cap` dollar limit through the local SQLite budget ledger (keep OpenAI Chat Completions at `n=1`; see [docs/test-your-harness.md](docs/test-your-harness.md)). The example live wrapper below calls the `claude` CLI; swap in your own harness binary.

```bash
git clone https://github.com/garrytan/g-harness-evals.git
cd g-harness-evals
bun install --frozen-lockfile

# List the 10-task public Harness Sanity Pack (no API key)
bun run quick-eval --list

# Run a 4-task keyless contract-smoke through the real local metering proxy and budget ledger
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

Example live wrapper (requires the `claude` CLI on `PATH` and `ANTHROPIC_API_KEY` exported; preflight costs $0 and projects `~$5.45` for the 4-task coding slice):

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

bun run quick-eval --adapter ./my-harness-adapter.sh --suite coding --dry-run --cap 10
bun run quick-eval --adapter ./my-harness-adapter.sh --suite coding --cap 10
```

Verify committed rankings, site data, and available benchmark receipts keyless:

```bash
bun scripts/scoreboard/build.ts --check
bun scripts/scoreboard/build-site.ts --check
bun run verify  # checks available receipts and reports archived/unavailable runs (requires a full git clone)
```

See [docs/test-your-harness.md](docs/test-your-harness.md) for the full adapter contract, [docs/verify.md](docs/verify.md) for verification scope, and [docs/replicate.md](docs/replicate.md) for isolated container replication.

## What didn't work and honest limits

- **`gbrain` vs plain notes on coding memory and owner attribution:** on returning coding projects (`v0.60.791.0`), `gbrain` session import tied plain notes in Claude Code (`+0.9` points `[-7.4, +10.2]`) and trailed plain notes by **26.9 points** in Codex (`57.9%` vs `84.7%`, `[-38.0, -16.7]`) at `2.06x` per-trial cost ([report](docs/benchmarks/2026-12-return-to-project/report.md)). On the second owner-attribution task set (`v0.60.809.0`), running the standalone importer without an agent dropped owner recall to **3.8%** (`9/234`) ([report](docs/benchmarks/2026-12-06-owner-identity-b2/report.md)).
- **Unmentioned skills rarely fire:** installing a skill pack without wiring a trigger or naming it in the prompt produced `0/30` skill opens on Claude Code, `0/451` on Hermes Agent in cheap-model coding, and `0/24` day-8 `/context-restore` opens without a startup trigger ([rule placement](docs/benchmarks/2026-11-20-h10-rule-placement-rerun/report.md), [cheap-model gstack](docs/benchmarks/2026-11-26-gstack-cheap-model/report.md), [return-to-project](docs/benchmarks/2026-12-return-to-project/report.md)).
- **Stacking `gstack` and `gbrain` blindly on sequential tickets:** stopped at the 15-window half-way look after two runner bugs truncated 104 of 150 runs; combined setups did not clear plain installs (`+1.0` points `[-5.9, +8.7]` at `3.04x` cost on Opus 5.5; `-4.1` points `[-10.4, +1.4]` at `3.87x` cost on Codex with GPT-6.2 Sol) ([report](docs/benchmarks/2026-12-always-on-engineer/report.md)).
- **OpenClaw `2026.11.12` built-in compaction at a tight 64K cap:** produced 29 harness errors, 25 trials exceeding 64K input tokens, and 2 failed compactions across the two plain runs ([report](docs/benchmarks/2026-11-30-context-folding/report.md)).
- **Scope limits and non-goals:** `bun run quick-eval` stages lightweight local stub fixtures on 10 public tasks as a fast wiring check, not a publishable benchmark. Public Terminal-Bench 2.1 and v0.3 tasks were visible during development ("dev" results); confirmatory claims require isolated container runs on sealed held-out task sets ([docs/sealed-custody.md](docs/sealed-custody.md)). Provider safety stops count as failures and exceeded 5% of trials on several coding runs (details in [docs/rankings.md](docs/rankings.md)).

## Documentation map

- **[docs/test-your-harness.md](docs/test-your-harness.md):** wrap any CLI harness or custom loop with `bun run quick-eval` in 5 minutes.
- **[docs/recipes/README.md](docs/recipes/README.md):** copy-paste prompts, note layouts, folding hooks, and access rules backed by merged reports.
- **[docs/harness-anatomy/teardowns.md](docs/harness-anatomy/teardowns.md):** deterministic cross-harness prompt, tool, and context teardowns ([index](docs/harness-anatomy/README.md)).
- **[docs/harness-anatomy/ideal-harness.md](docs/harness-anatomy/ideal-harness.md):** evidence-backed blueprint for building an agent harness.
- **[docs/methodology.md](docs/methodology.md):** frozen manifests, container isolation, metering proxy, and grading contract.
- **[docs/report-standard.md](docs/report-standard.md), [docs/glossary.md](docs/glossary.md), and <a id="corrections"></a>[docs/corrections.md](docs/corrections.md):** reporting rules, definitions, and every published correction.
- **[CONTRIBUTING.md](CONTRIBUTING.md):** keyless checks and contribution policy.

## Disclosures

The repository and the evaluation are run by Garry Tan. gbrain-evals, which supplies the simulated company the multi-user tasks take place in, is his project too. Every harness ran the same tasks, grading scripts, opening instructions and model through the same metering proxy. Public receipts let you verify published numbers; raw trial archives and sealed task inputs are not public by default ([docs/raw-archive.md](docs/raw-archive.md)). Still weigh the gstack, gbrain and QM rows with the lines below in mind.

gstack is Garry Tan's own project.

gbrain is Garry Tan's own project.

Disclosure: QM is a project of Y Combinator, which Garry Tan runs.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Hermes.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
