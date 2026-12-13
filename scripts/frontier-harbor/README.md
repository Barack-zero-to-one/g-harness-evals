# Frontier Harbor path (internal-task)

**Harbor 0.24.0 runs seven harnesses on the 52 pinned Terminal-Bench 2.1 tasks, every model call metered by our proxy, every task container behind an egress blocklist. An eighth, Cursor, calls Cursor's own servers.**

- **Harnesses:** Claude Code, Codex, Hermes and OpenClaw wrap our own pinned settings; Pi and mini-swe-agent are Harbor's stock classes with the model's real limits added. DeepSeek Harness (dsh) has no Harbor class, so agents.py has its own, on our multi-user profile. See [DeepSeek Harness](#deepseek-harness-dsh).
- **Models:** Opus 5.5 and Fable 5.1 (Anthropic), GPT-6.1 Sol and GPT-6 Astra (OpenAI), each at its real context window and max output, native effort high.
- **Web tools off:** no harness can search or fetch the web, and a check on the smoke's captured requests proves it before any counted trial. See [Web tools off](#web-tools-off).
- **Cursor:** the clean-room Cursor CLI on Opus 5.5 only. It calls Cursor's servers with `CURSOR_API_KEY`, so it has no proxy slot, and its cost is unreconciled and left out of the rankings. See [Cursor](#cursor).
- **Particle-1:** runs on Hermes, OpenClaw, Pi, dsh and QM only, through the proxy's Particle route (Chat Completions). Same harness settings as the frontier cells; only the model changes. See [Particle-1](#particle-1).
- **DeepSeek V4.1 Flash 1017:** runs on Hermes, OpenClaw, Pi and dsh only, through the proxy's OpenRouter route, pinned to DeepSeek's own endpoint. Same harness settings as the frontier cells; only the model and its route change. See [DeepSeek V4.1 Flash 1017](#deepseek-v41-flash-1017).
- **Keys:** a task container sees only a per-trial dummy token and the proxy URL. Harbor runs with a scrubbed environment. Only the metering proxy holds provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `PARTICLE_API_KEY`, `OPENROUTER_API_KEY`). The one exception is a Cursor cell: its task container receives `CURSOR_API_KEY` as a file, because the Cursor CLI calls Cursor's servers itself ([Cursor](#cursor)).
- **Proxy:** refuses hosted web tools, caps output at 128,000 tokens and writes every forwarded body to `<run>/jobs/<job>/<trial>/proxy-capture/` on the host, outside the task container, for the contamination audit.

## Files

| File | What it does |
|---|---|
| [pin.json](pin.json) | Harbor wheel and its hashed lock, TB2.1 commit, the 52 tasks with digests, the shared order, the kept sample, harness versions, model limits, the blocklist, licences |
| [harbor-requirements.txt](harbor-requirements.txt) | every package Harbor installs with, by version and sha256 (`uv pip install --require-hashes`) |
| materialize.ts | copies the pinned tasks into a run root with each image pinned by digest (`tb21`, or `swerebench` for the second source); `repo` copies a gstack-native repo task split instead ([Repo tasks and delivery arms](#repo-tasks-and-delivery-arms-harn-61)) |
| [pin-swe-rebench-07-2026.json](pin-swe-rebench-07-2026.json) | the second task source: 111 SWE-rebench July 2026 tasks with digests, base images by digest and size, the Harbor hub dataset version, its blocklist and licences |
| [swe_rebench_fetch.py](swe_rebench_fetch.py) | fetches the second source's tasks from the Harbor hub by content hash and checks them |
| [egress_blocklist.py](egress_blocklist.py) | a source's blocklist (pin.json's plus the source's hosts) and the sidecar build context with it |
| [swe-rebench-oracle-check.sh](swe-rebench-oracle-check.sh) | the one-VM oracle and nop check of the second source behind its blocklist, with the history audit of every image |
| [swe-rebench-history-audit.sh](swe-rebench-history-audit.sh) | whether the repository inside one task image holds anything past the task's base commit |
| plan.ts | reads a `frontier-harbor/1` preregistration: cells, trial ids, shard leases, Harbor jobs |
| [frontier_settings.py](frontier_settings.py) | renders each harness's settings and its `harness_settings.json` record (no Harbor import) |
| [agents.py](agents.py) | the Harbor installed-agent classes |
| [cursor-tool-hook.sh](cursor-tool-hook.sh) | the Cursor cell's tool-audit hook (POSIX sh): one line per tool call, `tool_name` only |
| [cursor-smoke-prereg.json](cursor-smoke-prereg.json) | the keyed one-trial Cursor smoke's preregistration (uncounted, [Cursor](#cursor)) |
| [broker.ts](broker.ts) | binds each trial's slot in the metering proxy with a fresh token |
| [egress.py](egress.py), [egress-sidecar/](egress-sidecar/) | Harbor's docker environment with a blocklist added to its egress sidecar |
| [vm-run.sh](vm-run.sh) | runs one shard |
| [clean-arm-preflight.ts](clean-arm-preflight.ts) | vm-run.sh's host-only clean-arm preflight: refuses a shard when a Capy drive or a user-level gstack install is reachable on the runner, and writes the `harness-evals/clean-arm-preflight@1` receipt |
| to-trials.ts | Harbor results into trial records, with requested and sent effort and infra classes; the mid-run journal and the recovery from a mirror ([A lost VM](#a-lost-vm)) |
| [recovery.ts](recovery.ts) | residual usage debits for recovered shards (`recovery.json`), shared by `to-trials.ts`, `plan.ts` and `analyze.ts` |
| truncation-recovery.ts | amendment 6 of `frontier-shootout-2026-11`: which effort_mismatch trials of a Hermes cell were Hermes's own thinking-only truncation recovery, read from the usage logs and kept request captures; analyze.ts scores them (spec `truncation_recovery: "amendment-6"`) and writes the original-rule view beside it |
| [trial-dir.ts](trial-dir.ts) | a record's Harbor trial directory for every reader of trial files: the `trials/` copy, or for a record `to-trials.ts recover` rebuilt with `paths {}`, the shard's `run/jobs/<harbor_job>/<harbor_trial>/` |
| [shard-hours.ts](shard-hours.ts) | amendment 7 of `frontier-shootout-2026-11`: a shard's `--timeout-hours` and `UBI_TTL_HOURS` from its canary's measured pace, logged at launch |
| merge-stages.ts | merges a staged run's shard directories into one results directory, with the exclusion list and rerun records |
| [subset.ts](subset.ts) | a copy of merged results without some trials (tasks, a Harbor exception, first runs in a time window, or a trial list), or with one harness's infra errors on one task scored as fails, for the sensitivity lines |
| [diagnosis-label.ts](diagnosis-label.ts) | labels each SWE-rebench task "needs diagnosis" or "pointed" by whether its instruction names a file the reference fix changes; `--check` recomputes every label from the downloaded dataset (`fable-diagnosis-2026-11`) |
| [feature-split.ts](feature-split.ts) | the paired split of two arms by a task label: each group's difference with a task bootstrap interval, the interaction, cost per solve, the cost ratio and the extra cost per extra solve (`fable-diagnosis-2026-11`) |
| [release-fetch-audit.ts](release-fetch-audit.ts) | counts the trials whose transcript shows a fetch of the task repository's own code at a ref other than its base commit (registries, module proxies, CDNs, git remotes), as attempted or fetched (`fable-diagnosis-2026-11` amendment 1) |
| refusals.ts | lists the trials with a provider safety refusal, read from each harness's own refusal marker and directly from Google `blockReason:*` and Gemini safety finish-reason records (`GEMINI_SAFETY_FINISHES`) in `proxy-usage.ndjson` |
| [recognition.ts](recognition.ts) | the recognition and compaction scan of `fable-5-2-coding-cc322-2026-11`: per trial, Claude Code `unrecognized_model` lines, compaction points and peak context, read from finished results or a running shard's raw Harbor trials (`--jobs`); exits 1 on an unrecognized model, a compaction below `--min-pre-tokens`, an unreadable compaction record or a trial with no agent log |
| [fake-upstream.ts](fake-upstream.ts) | keyless model upstream for the install check and, with `--tool-call`, the delivery smoke |
| [web-tools-check.ts](web-tools-check.ts) | after the smoke, before any counted trial: fails the shard (exit 4) when a cell's captured tool list holds a web search or web fetch tool ([Web tools off](#web-tools-off)) |
| [install-check.sh](install-check.sh), [install-check.json](install-check.json) | the one-VM install check and its receipt |
| [install-check-prereg.json](install-check-prereg.json) | the install check's own preregistration (one cell per agent class and model) |
| [qm_harbor.py](qm_harbor.py), [qm-call.mjs](qm-call.mjs), [qm-docker-shim.sh](qm-docker-shim.sh) | QM on this path ([QM](#qm)): its models, settings and setup commands; the signed admin calls and the turn, made from inside QM core; core's docker CLI, mapped to the task container |
| [qm-install-check.sh](qm-install-check.sh), [qm-install-report.py](qm-install-report.py), [install-check-qm-prereg.json](install-check-qm-prereg.json), [install-check-qm.json](install-check-qm.json), [install-check-qm-smoke.json](install-check-qm-smoke.json) | QM's keyless install check, its report writer, its cells, its receipt, and the metered one-trial-per-model smoke |
| [egress-probe/](egress-probe/) | a do-nothing task whose verifier checks the blocklist from inside a task container (install check step 3) |
| audit.ts, [answer-keys/](answer-keys/) | the contamination audit over captured requests: benchmark canary markers (via `--markers <json>` or `HE_AUDIT_MARKERS`, or `--allow-no-markers` to skip), Harness Leaderboard answer-key fingerprints (Apache-2.0, see its NOTICE.md), benchmark-fetch requests and gstack file reads |
| ../canary/gstack/ | the gstack regression canary rig: release arm builder, tier spec, exposure, install check and tier runner |
| [delivery.py](delivery.py), [delivery-pin.json](delivery-pin.json), [delivery/](delivery/) | the internal-task delivery arms (none, skill, hook, startup, placebo): each arm's files, commands and before-ready health checks per harness, and the hook, plugin and extension files they install |
| [delivery-smoke.sh](delivery-smoke.sh), [delivery_smoke.py](delivery_smoke.py) | the keyless smoke of every harness and arm on a repo task, and its checks |
| [analyze.ts](analyze.ts) | the harness x model analysis: pass rates with intervals, the noise view, paired comparisons and cost per solve (uses `runner/stats/frontier.ts`), the particle-1 against frontier model-swap contrast when the spec has a `model_swap` block ([../model-swap.ts](../model-swap.ts)), and per gstack arm the exposure counts, open rate per skill and token means |
| [gstack-arm.ts](gstack-arm.ts), gstack-build.ts, [gstack-builder/](gstack-builder/), [gstack-runtime.json](gstack-runtime.json) | the gstack arms (internal-task): spec parsing, the docker builder that installs pinned gstack the way a user does, the lock check, and each cell's install manifest |
| [gstack-bundle.sh](gstack-bundle.sh), [gstack-bundle-images.py](gstack-bundle-images.py), gstack-fingerprints.ts, [gstack-fingerprints.json](gstack-fingerprints.json), [interim.ts](interim.ts) | the gstack cheap-model run: the offline gstack bundle, its keyless setup check on every task image, gstack's setup output per host, and the half-way look ([gstack from the offline bundle](#gstack-from-the-offline-bundle-on-terminal-bench-21-harn-174)) |
| [gstack-names.ts](gstack-names.ts) | which skills a gstack lock holds and the name each host lists them under |
| [gstack-singles.ts](gstack-singles.ts), [gstack-catalog.json](gstack-catalog.json) | every single-skill removal per host at the pin, written to the run folder's `skills.json`; `gstack-arm.ts locks --arm <id>=<spec>` renders named arms (the stage 0 amendment's minus and diet arms) the same way and writes `locks/<host>/<id>.lock.json` |
| [gstack-check.sh](gstack-check.sh), [gstack-check.ts](gstack-check.ts), [install-check-gstack-prereg.json](install-check-gstack-prereg.json) | the keyless gstack install check (install-check.sh step 6) and its preregistration |
| [gstack-exposure.ts](gstack-exposure.ts) | gstack arms (internal-task): the skills each host listed in the first agent-loop request against the arm's lock, removed skills seen, skill opens and section reads, listing bytes and opened-body tokens, per trial |
| [ablation.ts](ablation.ts) | the frozen analysis of the gstack skill ablation (internal-task), read from [ablation-spec.json](../../docs/benchmarks/2026-11-10-gstack-skill-ablation/ablation-spec.json): `headroom` (stage 0, the none arm on each model's subset), `select` (stage 0, the minus arms and the diet from full-arm open rates), `opens` (amendment 2: re-measures each gstack record's opens from its unchanged capture, for `select --opens`) and `analyze` (main stage: per-arm rates, tokens and cost per solve, task-level pairs with Holm, pooled readings and the per-skill verdicts). `--stages` takes `plan.ts show --stages-out`, so a rerun record counts in the stage that planned its trial |
| [week.ts](week.ts), [week-plan.ts](week-plan.ts), [week_arms.py](week_arms.py), [pin-week-eng-2026-12.json](pin-week-eng-2026-12.json), [week-gbrain-bundle.sh](week-gbrain-bundle.sh), [week-pull.sh](week-pull.sh), [week-pilot-evidence.py](week-pilot-evidence.py), [week-memo-probe.py](week-memo-probe.py), [qm-docker-shim-week.sh](qm-docker-shim-week.sh), [qm-week.Dockerfile](qm-week.Dockerfile) | the always-on-engineer week run (internal-task): the sequencer, its `frontier-harbor-week/1` preregistration, the arms on Claude Code, Codex and QM, the week source pin, the gbrain bundle, the VM backup puller, pilot evidence, memorisation probe and QM week helpers ([The week run](#the-week-run)) |
| [context_arms.py](context_arms.py), [context-arms/](context-arms/), context-audit.ts, d1-analyze.ts, [d1-tasks.ts](d1-tasks.ts) | the context arms of `context-folding-2026-12` ([Context arms](#context-arms)): the plain, fold and api arms at a token budget, the per-trial budget and part-ran audit with its pilot check, and the frozen analysis |

## The preregistration (`frontier-harbor/1`)

```json
{ "schema": "frontier-harbor/1", "run_id": "<id>",
  "task_list": { "file": "scripts/frontier-harbor/pin.json", "sha256": "<optional>" },
  "shared_order_seed": "harn50-frontier-2026-11-07",
  "cap_usd": 0, "reserve_usd": 0, "concurrency": 4,
  "cells": [{ "id": "opus-cc", "model": "anthropic:claude-opus-5-5", "harness": "claude-code", "attempts": 1,
              "tasks": { "from": 0, "to": 52 }, "stage": "core", "priority": 1 }],
  "shards": [{ "name": "s1", "cells": ["opus-cc"], "lease_usd": 0 }] }
```

- **Task range:** positions `[from, to)` of the shared order (the task list sorted by sha256 of seed and id).
- **Leases:** the shard leases plus the reserve must fit the cap. Each lease must be at least concurrency x the worst-case reservation of one call, or concurrency x the shard's cell count x that reservation when `parallel_cells` is on.
- **Shards:** a cell runs on exactly one shard. vm-run.sh refuses a shard that is not in the preregistration, or a lease above the planned one.
- **Trial ids:** `<run_id>/<cell>/<task>/a<attempt>`. A stage never changes them.
- **Harness versions:** optional `"harness_versions": { "claude-code": "2.1.322" }` runs a harness at another release pin.json lists under `harnesses.<h>.releases`. Every job of that harness then names it, agents.py checks the installed binary against that release's sha256, and `plan.ts show` prints it. Without it, cells run pin.json's own version (2.1.312 for Claude Code). plan.ts refuses a version pin.json does not pin. When a job names an OpenClaw release, agents.py checks `openclaw --version` against it (HE-FRONTIER-002, or HE-CONTEXT-003 on a context cell). A QM release (`main@cca4ad07`) names a `yc-software/qm` commit and exec daemon sha256, and vm-run.sh builds that commit's images. On the Ubicloud path, vm-shard.sh smokes the shard's non-default releases through `smoke/smoke-prereg.json`, and web-tools-check.ts fails a cell whose smoke trial's `harness_settings.json` names another version, or names none for a non-default release.

### Interleaving cells

By default a shard runs its cells one after another. Two optional keys spread them over the same hours instead, so a slow afternoon or a provider outage hits every cell alike. A preregistration may set one of them, not both.

- **`"interleave_chunk": k`:** each cell and attempt runs as several Harbor jobs of at most k tasks, named `<cell>__a<n>__k<i>`, or `<cell>__a<n>__<stage>__k<i>` under a stage (chunk i of the cell's own task order). The jobs alternate across the shard's cells, chunk by chunk.
- **`"parallel_cells": true`:** vm-run.sh runs every cell of the shard at once, one lane per cell. A lane runs its cell's jobs in attempt order, up to concurrency trials at once, so the shard holds concurrency x cells trials at a time and its lease floor grows to match. A lane is the jobs whose config names that cell id exactly. Each job logs to `harbor-<job>.log` in the run root instead of the shared `harbor.log`.
- **Reserved stage names:** because a job name ending in `__k<digits>` is read as a chunk, plan.ts refuses a stage named k and digits (`k3`) or ending in `__` and that (`probe__k3`).

### Stages

```json
"stages": [{ "name": "stage0", "trials": {
  "opus-cc":   { "attempts": [1], "tasks": { "from": 0, "to": 52 } },
  "opus-pi":   { "attempts": [1], "tasks": { "from": 0, "to": 6 } } } }]
```

- **What:** an optional list of named subsets of the planned trials. Each selection is some attempts and a task range of one cell.
- **Rules:** a selection must sit inside its cell's planned trials, and a trial belongs to at most one stage. plan.ts refuses anything else.
- **Running one:** `plan.ts jobs --stage <name>`, `plan.ts check-shard --stage <name>` and `vm-run.sh --stage <name>`. The Harbor job is `<cell>__a<n>__<stage>`; without `--stage` it is `<cell>__a<n>`.
- **Never twice:** jobs leaves out every trial already in the shard's `trials.jsonl` or in a `--done <trials.jsonl>` file, so the main stage skips what stage 0 recorded, on the same VM or another.
- **One lease per stage:** a stage runs under `<run_id>:<shard>:<stage>` and the main stage under `<run_id>:<shard>`. Its lease is the planned lease less what the shard's other stages recorded. A later stage refuses to start until every trial of the shard's earlier stages is in the results directory's `trials.jsonl` or a `--done` file.
- **Records:** each trial record carries its `stage`. A later stage keeps the first `attestation.json` and appends its own to `attestations.jsonl`.

### Reruns and the staged merge

- **Ungraded trials:** a trial whose verifier output has no pytest summary line and shows a failed download from github.com is an `infra_error` with infra class `verifier_unavailable`, excluded pairwise and counted (amendments 4 and 6). `to-trials.ts scan-verifier` applies the same rule to records already written and writes the list; `--previous` names an earlier list and `--rerun-out` writes the trials it missed. A listed trial is rerun once with `vm-run.sh --rerun <list>` (`--rerun-stage rerun1-a<m>` for a later list), and a rerun that hits the rule again is never rerun.
- **Rerun:** `vm-run.sh --rerun <list.json>` (with `plan.ts check-shard --rerun` and `jobs --rerun`) runs the listed trials of a shard once more, in a fresh results directory, with their ids unchanged. Records carry `stage` `rerun1` and `rerun` 1, under the lease `<run_id>:<shard>:rerun1`. Every listed trial's first run must be in a `--done` file, and its spend counts against the planned lease.
- **Merge:** `merge-stages.ts --out <dir> --shard <name>:<label>=<dir> ... [--exclude <list.json> --rerun <name>:<label>=<dir> ...]` merges a shard's stage directories, which `merge-shards.ts` refuses. A listed trial takes its rerun record, or is written as excluded when it has none. A rerun its lease stopped (`lease_refused`) replaces nothing: its record keeps the first run's spend as `frontier.first_run_usd`, which `analyze.ts` counts in cost per solve. Each shard's tasks tree is left out of the run-plan comparison, because a run with per-model subsets gives each model's shards their own tree; the directories of one shard must share a tree, shards whose records cover the same tasks must share one too, and the merged manifest lists each shard's under `tasks_tree_sha256_by_shard` when they differ. The shard directories are never rewritten.

### The kept sample

- **What:** 8 Terminal-Bench 2.1 tasks the board already solves (pooled pass rate at least 0.95), pinned in `pin.json` under `kept_selection` with each source digest, image digest and pooled rate.
- **Rule:** TB2.1 tasks at or above 0.95 on the same board data as the 52, sorted by sha256 of `"<seed>\0<id>"` (seed `harn50-frontier-2026-11-07`), first 8.
- **Cells:** a cell with `"stage": "kept"` draws its task range from the kept order, and needs `"kept_task_list": { "file": "scripts/frontier-harbor/pin.json" }` in the preregistration. A model and harness may have one core cell and one kept cell (for example `opus-cc` and `opus-cc-kept`); any other repeat is refused.

### Task subsets

```json
"tasks": { "subset": "docs/benchmarks/2026-11-10-gstack-skill-ablation/subsets.json", "key": "opus", "sha256": "<optional>" }
```

- **What:** a cell's `tasks` (or a stage selection's) may name a subset file instead of a range. The file is `{ "subsets": { "<key>": { "tasks": [ids] } } }`.
- **Order:** the listed ids run in the shared order, the same rule as a range.
- **Refused (HE-FRONTIER-005):** a missing file or key, a sha256 that does not match, or an id that is not a pinned task.
- **Stages:** a stage may select a subset (it must sit inside the cell's tasks) or positions `[from, to)` of the cell's own list. Trial ids, jobs, check-shard and never-twice work as for a range.

### gstack arms (internal-task)

```json
"gstack_pin": { "repo": "garrytan/gstack", "commit": "<40 hex>" },
"cells": [{ "id": "opus-cc-full", ..., "gstack": { "arm": "full", "spec": "full",
  "lock": "docs/benchmarks/<run>/locks/claude/full.lock.json", "spec_sha256": "<sha256 of the spec>" } }]
```

- **Arms:** `none` (nothing installed, checked absent), `full`, `minus-<skill>` (`full,-skill:<skill>`) and `diet` (several removals). Claude Code, Codex and Hermes only. One cell per model, harness and arm.
- **Install:** vm-run.sh step 1b builds each arm before any lease, in a docker builder at `gstack_pin`: the pinned checkout, `bun install --frozen-lockfile`, `./setup --host <h> --no-browser`, telemetry and update checks off, then gstack's own render of the spec. agents.py uploads the runtime and tree and checks every file against the lock.
- **Where:** Claude in `~/.claude/skills` (router at `gstack/SKILL.md`), Codex in `~/.gstack/arms/codex/.agents/skills`, Hermes in one `gstack` category. Harbor copies each to the folder the harness reads.
- **Refused:** HE-FRONTIER-009 when the render, the checkout or the container does not match the preregistered lock; HE-FRONTIER-008 when gstack refuses the render, the builder fails, a path the tree names would be missing, or the skills folder holds a SKILL.md the lock does not list.
- **Listing:** Claude Code does not list a skill whose frontmatter sets `disable-model-invocation: true` (land-and-deploy and modernize at 1.98.0.0). `skills.json` names them per host (`unlisted`), and each cell manifest carries `expected_listed`.
- **Check:** `gstack-check.sh` runs every host's none, full and minus-retro arms against the fake upstream and compares the first request's skill listing with the lock. A harness whose none arm captured no request fails each of its gstack arms with "no none-baseline request for <harness>". It also runs gstack-skill-start in the task image with every packet captured, and probes the 52 pinned task images.
- **Fails closed:** the check passes only when `vm-run.sh` exits 0 and every step it depends on finishes and passes. Any failure, including a script that stops early, leaves `gstack-check.json` with `"pass": false` and a `reasons` list saying what failed. `install-check.sh` also fails when its own `vm-run.sh` or `gstack-check.sh` exits non-zero, whatever their reports say, and lists its failures under `reasons` in `install-check.json`.

`bun scripts/frontier-harbor/plan.ts show --prereg <file>` prints the cells, the trial count and each shard's lease.

## gstack arms (the regression canary)

- **What:** a Claude Code or Codex cell may carry `"gstack": { "sha", "version", "host", "tar", "tar_sha256" }`. Its agent class installs that gstack release into the task container after the harness and our settings are in place. A cell without it renders byte for byte what it did before (`tests/canary-gstack.test.ts` checks this against recorded goldens).
- **The tar:** ../canary/gstack/build-arm.sh runs gstack's own `./setup --host claude` or `--host codex` with the browser off, in a keyless container, for the home layout in ../canary/gstack/arm.json. Its sidecar `<tar>.json` records the commit, VERSION, skills, gstack's Claude settings and whether gstack's bin helpers run in the task image.
- **Where each host reads it:** Harbor's Claude Code class runs with `CLAUDE_CONFIG_DIR=/logs/agent/sessions` and copies `~/.claude/skills` there, so the skills go to `~/.claude/skills`. Claude Code does not read `~/.claude/settings.json` under that config dir, so gstack's hooks are merged into the `--settings` file Harbor passes: keys we lack are added, list entries appended, and ours kept on any clash. Harbor's Codex class runs with `CODEX_HOME=/tmp/codex-home` and only adds files there, so gstack's setup runs with that `CODEX_HOME` and its skills go to `/tmp/codex-home/skills`.
- **Checked at install:** the tar's sha256, the agent's HOME, no gstack there before, then the router, the skill count, VERSION and the checkout's commit against the sidecar (`install_checks.gstack` in `harness_settings.json`). A mismatch fails agent setup.
- **After a Claude Code run:** gstack's setup links each skill to the checkout by absolute path (`/root/gstack/...`), and Harbor's copy keeps those links in the trial's session dir on the host. Harbor's end-of-trial scrub stats them, gets a permission error on the host's `/root` and fails the job. So when the run ends, the agent class deletes every link under `/logs/agent/sessions/skills` from inside the container (the files are still the container user's until Harbor chowns the logs) and records the count as `install_checks.skill_links_dropped`.
- **Plan rules:** two cells may share a model and harness when their gstack arms differ. A cell may carry its own `task_list`. vm-run.sh `--canary-spec` runs a spec only after `scripts/canary/gstack/spec.ts check` renders it again from its recorded inputs byte for byte; it is never counted, and the attestation records the spec's sha256.
- **Exposure:** ../canary/gstack/exposure.ts adds each trial's `first_request_has_product` and `product_calls`, read from the captured bodies. audit.ts's `GSTACK_FILE` also matches prefixed gstack skill folders (`skills/gstack-review/`), the Codex layout.

## Effort

- **Asked:** effort high on every cell (`output_config.effort` on Anthropic, `reasoning_effort` on OpenAI).
- **Never rewritten:** the proxy records what each request sends and changes nothing.
- **Checked per trial:** to-trials.ts reads the captured bodies. Agent-loop requests are the ones on the cell model that declare at least one tool (all cell-model requests when none do). Records carry `efforts_agent_loop` (`requests`, `matching`, `sent`) and `effort_flag`.
- **A miss is excluded:** a trial whose agent loop sent any other effort is an `infra_error` with infra class `effort_mismatch`, excluded pairwise and counted. It is not a `harness_error`, because methodology item 9 counts a `harness_error` against the harness, and here our settings, not the harness, failed to reach the model.
- **Housekeeping calls don't count:** a request on another model, or one that declares no tool, is not agent loop. Hermes's session title is one (next section).
- **Pi:** Harbor's Pi provider block skips Pi's model catalog, so Pi 1.5.0 sent budget thinking (`thinking.type: enabled`). frontier_settings.py adds `compat: { forceAdaptiveThinking: true }` to each Anthropic model entry, the flag Pi's own catalog sets for these models (`packages/ai/catalog/families/anthropic.ts:112`; models.json accepts it, `packages/coding-agent/src/core/model-config.ts`). Pi then sends adaptive thinking with `output_config.effort: high`.

### Hermes housekeeping

- **Session title:** Hermes v0.23.1 makes no session-title call on a one-shot run, which is how agents.py runs it (`agent/turn_context.py`: `agent_is_oneshot`, "nothing shows a one-shot's title"). v2026.9.24 named each session with one call on the cell model, reasoning off; amendment 1 of frontier-shootout-2026-11 moved every Hermes cell to v0.23.1, so that metered line is gone.
- **Local-server probes:** at start Hermes probes the base URL for LM Studio, Ollama, llama.cpp and vLLM (`agent/model_metadata.py`, `detect_local_server_type`: GET `/api/v1/models`, `/api/tags`, `/v1/props`, `/props`, `/version`, plus POST `/api/show`). The proxy refuses them (403, not allowlisted). Hermes reads any non-200 as "not a local server", the same verdict it reaches on api.openai.com and api.anthropic.com, where it skips the probes. So refusing them changes nothing, and they stay refused.
- **Seen in the install check:** hermes-opus had 9 refused requests and hermes-sol 7, all of these probes and model-list GETs, and both went on to their agent loop (install-check.json, `requests_refused`).
- **Anthropic SDK:** Hermes imports the `anthropic` package lazily, and its install.sh does not install the extra. agents.py runs `hermes pm install --extra anthropic` under the same `HERMES_HOME` install.sh used, so the extra lands in the environment the `hermes` launcher runs on, and checks that environment's `anthropic` is pin.json's 0.125.0 (Hermes's own uv.lock at v0.23.1).

## Particle-1

**`particle:particle-1` runs on Hermes, OpenClaw, Pi, dsh and QM with the settings those harnesses use for Opus 5.5 and GPT-6.1 Sol. Only the model and its route change.**

- **Route:** `<proxy>/<trial>/particle/v1`. Particle speaks only OpenAI Chat Completions, and the proxy forwards only `POST /v1/chat/completions` there.
- **Limits:** window 1,048,576 tokens. Output cap 128,000, the cap every other model here runs under (Particle's own default is 32,000 and it clamps above 131,072).
- **Effort:** `reasoning_effort` high. Particle serves medium and high at the same effort, and high is its default (docs.particle.ai/reasoning). Our multi-user Particle configs send medium; `harness_settings.json` lists that as a difference.
- **Hermes:** `--provider custom:particle`, the `custom_providers` entry of [config.particle.yaml](../../harnesses/hermes/config/config.particle.yaml). Hermes sends no effort or cap of its own on a custom endpoint, so `extra_body` adds `reasoning_effort: high` and `max_completion_tokens: 128000`.
- **OpenClaw:** provider `particle` on api `openai-completions`, as [openclaw.particle.json](../../harnesses/openclaw/config/openclaw.particle.json): `utilityModel` is the cell model and memory search is off (Particle has no embeddings route).
- **Pi:** Harbor resolves a custom endpoint only for providers it knows, and it knows no Particle. So agents.py writes Pi's `models.json` itself: provider `harbor-endpoint`, api `openai-completions`, the model's real limits.
- **dsh:** its multi-user Particle route rows, [route.particle.patch.yml](../../harnesses/dsh/config/route.particle.patch.yml): provider `he-particle` on api `openai-completions`, `reasoning_effort` high, `max_completion_tokens` 128,000, the system role, no `store`. The token is `HE_MODEL_API_KEY` ([DeepSeek Harness](#deepseek-harness-dsh)).
- **QM:** a QM custom provider, `he-particle` (protocol openai), on the Particle route, registered through QM's admin API ([QM](#qm)). Added by the MCP-at-scale run's Amendment 6.
- **Keys:** the container gets `OPENAI_BASE_URL` (the Particle route) and `OPENAI_API_KEY` (the per-trial token), the names each harness's provider block reads. No container variable is named `PARTICLE_*`. `PARTICLE_API_KEY` reaches the proxy's process only.
- **Refused:** a Particle cell on Claude Code, Codex or mini-swe-agent stops with HE-FRONTIER-012 ([docs/errors.md](../../docs/errors.md)) in plan.ts and at class setup. Their pin.json model row lists the five harnesses that have a route (dsh's is its multi-user Particle route, [DeepSeek Harness](#deepseek-harness-dsh); QM's is a custom provider, [QM](#qm)).
- **Cost:** priced from runner/pricing ($0.25 input, $0.03 cached, $1.00 output per million tokens, peak rates). One call reserves about $0.48, so a shard of four concurrent Particle trials needs a lease of at least $1.92.
- **Install check:** install-check-prereg.json has four Particle cells, and fake-upstream.ts answers the Particle route the way Particle does (`reasoning_content` first, the model echoed as `particle-ai/particle-1`). The committed install-check.json, from uncounted smoke 7 on 2026-11-10, includes them (`hermes-particle`, `openclaw-particle`, `pi-particle`, `dsh-particle`).
- **Not checked keyless:** whether Particle accepts every field each harness sends (Pi's `store: false` and `developer` role, for example). The first paid smoke trial shows it.

## DeepSeek V4.1 Flash 1017

**`openrouter:deepseek/deepseek-v4.1-flash-1017` runs on Hermes, OpenClaw and Pi with the settings those harnesses use for Opus 5.5 and GPT-6.1 Sol. It is the same model id the multi-user path uses.** dsh runs it too; see [DeepSeek Harness (dsh)](#deepseek-harness-dsh).

- **Route:** `<proxy>/<trial>/openrouter/v1`, Chat Completions only. The proxy code is the multi-user path's: every request goes to DeepSeek's own endpoint (`provider.only [deepseek]`, no fallbacks, `max_price` at the price row). A models array, `route`, `plugins`, an `openrouter:` server tool, `web_search_options` (either runs a web search on OpenRouter's servers) and the `:online`, `:nitro` and `:floor` suffixes are refused (HE-PROXY-008).
- **Served elsewhere:** a response OpenRouter says another provider served is HE-PROXY-009. to-trials.ts marks that trial infra, class `served_elsewhere`.
- **Limits:** window 1,048,576 tokens, from OpenRouter's endpoint list for the DeepSeek endpoint (read 2026-11-09). Output cap 128,000, the cap every other model here runs under (the endpoint allows 393,216).
- **Effort:** high, as OpenRouter's `reasoning {effort: high}`. The model offers none, low, high and max.
- **Reasoning passed back:** DeepSeek thinking mode refuses a tool-call turn replayed without its reasoning. Each harness passes it back:
  - **Pi:** `reasoning_details`.
  - **Hermes:** `reasoning`, `reasoning_content` and `reasoning_details`, all three (v0.23.1's built-in openrouter provider carries every reasoning field on any base URL).
  - **OpenClaw:** `reasoning`.
  - `harness_settings.json` records the field per harness, and each trial record has `frontier.reasoning_replay`.
- **Hermes (amendment 1 of frontier-shootout-2026-11):** `--provider openrouter`, Hermes's built-in OpenRouter provider, with `OPENROUTER_BASE_URL` at the proxy's OpenRouter route. That provider sends OpenRouter's `reasoning` field only when the host is openrouter.ai, and it reads config `extra_body` only for custom providers (as of v0.23.1). So agents.py writes the pinned [he-openrouter-effort](hermes-plugins/he-openrouter-effort/) plugin into `$HERMES_HOME/plugins` and the config enables it. It adds `reasoning {effort: high}` and `max_completion_tokens` (the cell's cap) to every agent request. Each file's sha256 is in pin.json; a mismatch stops the trial (HE-FRONTIER-015). Compression summaries don't pass through the plugin and carry no effort (housekeeping). Our multi-user pin still uses `custom:openrouter-proxy`: at v2026.9.24 that provider dropped every replayed turn's `reasoning_details` behind the proxy.
- **OpenClaw (amendment 1):** provider `openrouter`, OpenClaw's bundled provider id, with the base URL at the proxy, api `openai-completions` and `compat.thinkingFormat: openrouter`. Under a custom id OpenClaw rewrote every tool-call id to letters and digits, which broke Gemini's thought-signature replay. The bundled provider keeps the ids. `music_generate` and `video_generate` are denied, so the system prompt differs from the custom id's only in a dropped `openai-whisper-api` skill line and `openrouter/<model>` in place of `openrouter-proxy/<model>`.
- **Pi:** Harbor would point Pi's openrouter provider at `OPENROUTER_BASE_URL` with `OPENROUTER_API_KEY`, names no container holds. So agents.py writes Pi's `models.json` as for Particle, plus Pi 1.5.0's own catalog row for this model (`thinkingFormat: openrouter`, reasoning on assistant turns, `max_completion_tokens`).
- **dsh:** the pin.json model row lists dsh. Its Harbor class is `FrontierDsh` ([DeepSeek Harness (dsh)](#deepseek-harness-dsh)).
- **Keys:** Pi gets `OPENAI_BASE_URL` (the OpenRouter route) and `OPENAI_API_KEY` (the per-trial token), and dsh the token as `HE_MODEL_API_KEY`. Hermes and OpenClaw get `OPENROUTER_BASE_URL` and `OPENROUTER_API_KEY` set to the same route and the per-trial token, never the real key. The real `OPENROUTER_API_KEY` reaches the proxy's process only, and vm-run.sh strips it from everything else.
- **Refused:** a DeepSeek cell on Claude Code, Codex or mini-swe-agent stops with HE-FRONTIER-012.
- **Cost:** priced from the runner/pricing row ($0.30 input, $0.006 cached, $1.20 output per million tokens, the endpoint's peak rates). One call reserves about $0.57, so a shard of four concurrent DeepSeek trials needs a lease of at least $2.30.
- **Install check:** install-check-prereg.json has three DeepSeek cells (`pi-deepseek`, `hermes-deepseek`, `openclaw-deepseek`). fake-upstream.ts answers the OpenRouter route like DeepSeek does, including the refusal of a tool-call turn replayed without reasoning. install-check.sh fails a DeepSeek cell that replays no reasoning. The committed install-check.json, from uncounted smoke 7 on 2026-11-10, includes them.
- **Checked keyless with the real binaries:** `tests/frontier-harbor-deepseek.test.ts` runs Pi, Hermes and OpenClaw (set `HE_TEST_PI_BIN`, `HE_TEST_HERMES_BIN`, `HE_TEST_OPENCLAW_BIN`) through the proxy to fake-upstream.ts. Each sent effort high and the 128,000 cap and passed reasoning back.
- **Not checked keyless:** whether OpenRouter's DeepSeek endpoint accepts every field each harness sends (Pi's `store: false`, OpenClaw's `tool_choice`). The first paid smoke trial shows it.

## Gemini 4 Carbon and Hydrogen on Google's Gemini API (amendment 2 of frontier-shootout-2026-11)

- **Route:** every Carbon and Hydrogen cell, in Gemini CLI, Hermes, OpenClaw and Pi, goes to Google's Gemini API through the proxy's google route (`<proxy>/<trial>/google`), keyed with `GEMINI_API_KEY`, which only the proxy holds. The OpenRouter rows for both models list no harness.
- **Each harness's own Gemini provider:**
  - **Hermes:** provider `gemini` (its native generateContent client), with `GEMINI_BASE_URL` set to `<route>/generativelanguage.googleapis.com/v1beta`. Hermes v0.23.1 picks its native client only when the base URL contains that host name (`agent/gemini_native_adapter.py` `is_native_gemini_base_url`, a substring test). The proxy drops exactly that one segment, once, on the google route only (`GOOGLE_HOST_SEGMENT`).
  - **OpenClaw:** its bundled `google` provider id on api `google-generative-ai`, baseUrl `<route>/v1beta`.
  - **Pi:** the `harbor-endpoint` provider on api `google-generative-ai`, baseUrl `<route>/v1beta`, with the thinkingLevelMap of Pi's Gemini 4 Argon catalog row.
- **Effort:** thinkingLevel high on every agent request. Hermes writes it in lower case, OpenClaw and Pi as `HIGH`. to-trials.ts matches Gemini agent-loop requests by route (Google's bodies name no model) and reads the level in either case.
- **Output cap:** 65,536 (Google's standard output limit). OpenClaw sends none, so the proxy writes it. Hermes sends its own 65,535 and has no setting for it, which is declared.
- **Reasoning replayed:** each harness sends every functionCall part's `thoughtSignature` back byte for byte (checked keyless with the real binaries, `tests/frontier-harbor-replay.test.ts`). Each trial's `frontier.reasoning_replay` counts the replayed model turns whose first function call carries its signature.
- **Logged on every line:** the finish reason, and on a non-2xx answer its Retry-After and error body with every credential masked.

## Web tools off

**No harness in a codegen cell may search or fetch the web (ruling of 2026-11-09).** A check found Hermes's default keyless web search returned a TB2.1 task's solve.sh and test file, and a particle-1 trial passed with them. The host blocklist did not catch it, because the search runs through public free tiers of search vendors.

| Harness | Setting on this path | Source |
|---|---|---|
| Hermes v0.23.1 | `web.keyless_fallback: false` and `agent.disabled_toolsets: [web, browser]` in the config agents.py writes, plus `x_search` on xAI, where Hermes turns that toolset on whenever xAI credentials are present (amendment 19; [hermes-agent#68001](https://github.com/NousResearch/hermes-agent/issues/68001)) | `website/docs/user-guide/features/web-search.md` (keyless ring, also turns `keyless_rescue` off) and `configuration.md` "Global Toolset Disable" at the pinned commit; `plugins/web/keyless_mcp.py` is the Exa, Parallel and Keenable route |
| OpenClaw 2026.10.6 | `tools.deny` gets `group:web` (web_search, x_search, web_fetch) and `browser`; `tools.web.search.enabled` and `tools.web.fetch.enabled` false; Harbor's `disable_web_search` kept | `docs/gateway/config-tools/tool-policy.md`, `docs/tools/web.md`, `docs/tools/web-fetch.md` in the npm package |
| Claude Code 2.1.312 | `--disallowedTools WebSearch,WebFetch` and `permissions.deny [WebSearch, WebFetch]` (unchanged) | Harbor `disallowed_tools`; [settings.json](../../harnesses/claude-code/config/settings.json) |
| Codex 0.165.0 | `web_search = "disabled"`, `tools.web_search = false`, `external_web_access = false` (unchanged) | Harbor `web_search`; [config.toml](../../harnesses/codex/config/config.toml) |
| Pi 1.5.0 | nothing to turn off: it ships no web tool (`dist/core/tools`: read, bash, edit, write, grep, find, ls, powershell) | the npm package |
| mini-swe-agent | nothing to turn off: one bash tool | Harbor's stock class |
| DeepSeek Harness 0.2.2-rc.1 | the multi-user adapter's rows in the profile agents.py writes: `web`, `web-search-deepseek`, `web-deepseek-api`, `web-fetch-http` and `tool-web` disabled; setup refuses a composed profile (`dsh --dump-config`) where one is on. The 22 native tools left hold no web tool (`tests/fixtures/frontier-harbor/dsh-tools.json`); with the rows taken out, `web_fetch` comes back and the check catches it | [base.patch.yml](../../harnesses/dsh/config/base.patch.yml), `tests/frontier-harbor-dsh.test.ts` |
| Cursor | FrontierCursor (agents.py). Web fetch is denied (`permissions.deny WebFetch(*)`); **web search has no documented off switch**, so it is the documented exception and the F1 audit applies | [harnesses/cursor/README.md](../../harnesses/cursor/README.md), "Web tools" and "Clean-room rebuild" |

The browser tools count as web fetch: they load any URL the model names.

### The check

- **When:** `scripts/ubicloud/vm-shard.sh` runs it after the smoke and before vm-run.sh: `bun scripts/frontier-harbor/web-tools-check.ts --smoke ~/shard/smoke/results --prereg <prereg> --name <shard>`.
- **What it reads:** for each cell of the shard, the smoke trial of the same harness and model (else harness and provider), and every tool its captured requests offered the model (`<smoke>/agents/run/jobs/<job>/<trial>/proxy-capture/proxy-requests.ndjson`). Codex declares its tools in a Responses `additional_tools` input item, not `tools`, and the check reads both.
- **A web tool:** a name or hosted type with a web word (web, browser, url, http, exa, parallel, keenable, tavily and the like), a description that names a web tool or a web vendor, or a first sentence that says it searches the web, fetches a URL or drives a web browser.
- **Fails (exit 4, HE-FRONTIER-011):** a web tool in any cell, or a cell with no captured tool list. Each line names the cell and the tool. So a counted shard needs its smoke: `--no-smoke` stops it here.
- **Writes:** `~/shard/smoke/results/web-tools.json`, the tool names per cell. No body or description.
- **Cursor:** its row reads "web tools not disableable (documented), audit applies". It does not fail the shard and does not pass silently.
- **Checked against real captures:** every tool in the committed anatomy captures of Claude Code, Codex, OpenClaw, QM and Harness Zero passes. The multi-user Hermes captures fail on `web_search`, `web_extract`, the browser tools and `execute_code`, whose description offers `web_search` (`tests/frontier-harbor-web-tools.test.ts`).
- **Not seen by it:** a tool a harness keeps behind its own tool search and never lists in a request (Claude Code's ToolSearch, OpenClaw's tool_search). The config switches above remove those from the catalog too. The Capy shard path (vm-run.sh by hand) does not run the check; run it on the smoke yourself first.

## Zero data retention

Since 2026-11-14 the OpenAI organization behind the shared key enforces zero data retention. A Responses request that chains on `previous_response_id` gets HTTP 400 ("Previous response cannot be used for this organization due to Zero Data Retention"), so a harness that chains would lose every OpenAI trial at its second turn.

- **The probe:** in the install check, `fake-upstream.ts` answers a Responses request that declares a function tool with one call of that tool (its required arguments filled with placeholders), or a custom tool with one call whose input is `true`, so the harness runs it and sends a second turn. It finds tools inside namespaces too: pinned Codex 0.165.0 declares all of its tools that way, led by the custom JavaScript tool `functions.exec`. It refuses a chained request with the same 400.
- **The check:** `bun scripts/frontier-harbor/zdr-check.ts --smoke <install check out dir> --prereg <prereg> --cells a,b`. For each OpenAI cell it reads the install check trial of the same harness and model. A cell passes when no request chained and one Responses request carried the tool's output (`function_call_output`); Chat Completions only passes too, since there is nothing to chain. Anything else fails (exit 4, HE-FRONTIER-013). It writes `zdr.json`, counts only.
- **In the install check:** every OpenAI cell of Codex, Hermes, OpenClaw, Pi and dsh, in `install-check.json` under `zdr`. mini-swe-agent declares no tools, so the probe can't drive it to a second turn; no counted cell runs it.
- **The gate:** `scripts/ubicloud/run-shard.sh --zdr-gate <install check results dir>` runs the check for the shard's OpenAI cells before any VM, and refuses the shard when it fails, when no gate is given, or when the install check ran at a commit whose `pin.json`, `frontier_settings.py`, `agents.py` or `harnesses/<harness>/` differ from the shard's.

## DeepSeek Harness (dsh)

**dsh 0.2.2-rc.1 runs through `FrontierDsh`, an installed-agent class of our own, with the headless profile our multi-user adapter writes. Only the permission preset and the window differ.**

- **No Harbor class to subclass:** Harbor 0.24.0's agent list (`harbor.models.agent.name.AgentName`, 47 agents) has no dsh or DeepSeek Harness. DeepSeek appears there only as a model provider of deerflow, eve and mcode. So `FrontierDsh` is a `BaseInstalledAgent` in the style of Harbor's Pi class.
- **Install, at agent setup:** Node 24 through nvm, then `npm ci --strict-allow-scripts` of [harnesses/dsh/package.json](../../harnesses/dsh/package.json) and its lock. Both are checked by sha256 against pin.json. dsh and every plugin its profile names come from that lock. Nothing is installed when the agent runs: no `dsh plugin add`, no package manager.
- **Profile:** `$DSH_HOME/profiles/headless/cordis.patch.yml` is the multi-user adapter's `route.<provider>.patch.yml` and `base.patch.yml`, rendered the way adapter.sh renders them (`frontier_settings.dsh_profile_patch`). One row is added: `contextWindow` on the model entry (the adapter states none, so dsh falls back to 1,000,000). DSH_HOME and DSH_AGENTS_HOME are fresh under `/tmp/frontier-dsh`.
- **Setup checks:** `dsh --version` must be the pin. `dsh --profile headless --dump-config` must show the web, DeepSeek-hosted and instruction-file plugins off, telemetry `DISABLED` and the default model on the proxy route. The composed tree is kept as `agent/dsh-config.yml`.
- **Run:** `dsh --profile headless --json --permission-mode danger-full-access --approval-policy never -`, the instruction on stdin, in the task's working directory. Events go to `agent/dsh.jsonl`.
- **Container env:** `HE_MODEL_API_KEY` (the per-trial token, which the profile names by `apiKeyEnv`), `DSH_HOME`, `DSH_AGENTS_HOME` and `DSH_TELEMETRY_MODE=DISABLED`. No other key name.

| Setting | Value | Source |
|---|---|---|
| Version | `@deepseek-ai/dsh@0.2.2-rc.1`, npm integrity and lock sha256 in pin.json | [harnesses/dsh/pin.json](../../harnesses/dsh/pin.json) |
| Profile | `headless` | dsh's one-shot profile, as the multi-user adapter |
| Permissions | `danger-full-access`, approvals `never` | Harbor's equivalent: Harbor runs Codex with `--dangerously-bypass-approvals-and-sandbox`, Claude Code with `bypassPermissions`, Hermes with `--yolo`. dsh's `workspace-write` confines shell writes to the working directory and /tmp under Landlock (seen keyless: a write elsewhere was denied), and TB2.1 tasks write outside it. The multi-user pin keeps `workspace-write` |
| Effort | `reasoning: high`, model `reasoningEfforts {high: high}` | route patches. Sent as `output_config.effort` (Anthropic), `reasoning.effort` (OpenAI, OpenRouter) or `reasoning_effort` (Particle) |
| Output cap | `maxTokens` 128,000 | route patches, the multi-user cap |
| Window | `contextWindow` = pin.json model row | added here |
| Compaction | dsh-compaction-basic default, `floor(min(0.8 W, W - O - 65,536))`, 800,000 on Opus 5.5 | shipped default |
| Web plugins | off | base.patch.yml |
| Instruction files | none auto-loaded: `agent-instructions` off. Setup records the AGENTS.md / CLAUDE.md files on disk and any skill directory (`install_checks.instruction_files`) | base.patch.yml |
| Housekeeping model | the session-title call (no tools, 4,096 cap) on the cell's own route and model: dsh's shipped default, which runs on every route, so it stays. Metered, never agent loop | harnesses/dsh/pin.json `housekeeping_model` |
| Reasoning replay | signed thinking block (Anthropic), encrypted reasoning item (OpenAI), `reasoning_content` (Particle), `reasoning_details` (OpenRouter), each sent back on the tool-call turn | dsh's pi-ai layer; checked keyless in the container test |

- **Cells:** Opus 5.5, GPT-6.1 Sol, particle-1 and DeepSeek-V4.1-Flash-1017 (native). pin.json's particle-1 and DeepSeek rows list dsh.
- **DeepSeek-V4.1-Flash-1017:** runs on the proxy's OpenRouter route (`<proxy>/<trial>/openrouter/v1`, Chat Completions), pinned to DeepSeek's own endpoint as in [DeepSeek V4.1 Flash 1017](#deepseek-v41-flash-1017). pin.json's row `openrouter:deepseek/deepseek-v4.1-flash-1017` lists dsh, and frontier_settings.py and plan.ts accept the `openrouter` provider for dsh.
- **Install check:** four dsh cells (`dsh-opus`, `dsh-sol`, `dsh-particle`, `dsh-deepseek`), on the fake upstream's Anthropic, OpenAI, Particle and OpenRouter routes.
- **Tests:** `tests/frontier-harbor-dsh.test.ts`. Keyless layers: the pin and plan, the rendered settings, the dump check on a real `--dump-config` (`tests/fixtures/frontier-harbor/dsh-dump-config.yml`), the class against a stub of Harbor, and the web-tools check on dsh's real tool list. With docker, the real dsh in harnesses/dsh's image runs one tool turn per route against `tests/fixtures/dsh/fake-upstream.ts`.
- **Not checked keyless:** whether OpenRouter's DeepSeek endpoint accepts the replayed `reasoning_details`. The first paid smoke trial shows it.
## gstack arms: what reached the model

- **Cell block:** a cell may carry `"gstack": { "arm", "spec", "lock", "spec_sha256" }`; `lock` is the repository path of the arm's gstack lock file. A cell without it is a plain cell.
- **Exposure check, per trial:** to-trials.ts parses the first agent-loop request (the effort check's definition) for the host's skills listing: Claude Code's skill_listing system-reminder, Codex's `<skills_instructions>` catalog, Hermes's `<available_skills>` index. The listed gstack skills must equal the lock's skills, less the ones the host never lists (Claude Code drops skills with `disable-model-invocation`: land-and-deploy and modernize). A miss is an `infra_error`, infra class `gstack_exposure_mismatch` (HE-FRONTIER-010), excluded pairwise and counted. Harbor's own skills copy ends in `|| true`, so this check is the only guard.
- **Removed skills:** listing entries and `skills/<dir>/...` paths of a gstack skill outside the lock, in any request, go into `removed_seen`. Bare words such as review or verify never count.
- **Opens:** Claude Code Skill calls, Hermes skill_view, and any tool call naming a skill's SKILL.md (Read, Bash, Codex exec, Hermes read_file or terminal). For Codex's code-mode `exec`, the `output` fields inside the JSON lines it prints are read too, so a body that comes back escaped still counts; when one exec batches several reads and any returns a skill body, every skill path that exec names counts as opened. Reads of the files in a skill's `sections/` folder count apart, as `section_reads`.
- **Tokens:** `listing_bytes` is the gstack entries of the first agent-loop request. `opened_body_tokens` is the bytes of the tool results that returned a SKILL.md or section, each once, over the trial's bytes per token (captured bytes over the proxy's input tokens).
- **Audit:** the clean-arm check (`gstack_reads`) runs on plain cells and the `none` arm only. gstack arms show their exposure, removed skills and opens instead.

## Egress

- **How:** Harbor's sidecar (gost and nftables) only knows allowlists. Ours adds a blocklist service; public mode sends every TCP connection through it. gost matches the TLS SNI or the HTTP Host.
- **Blocked:** the Terminal-Bench site and the Harbor hub, the leaderboard Space, the Hugging Face dataset viewer API, `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com` and the Vertex AI hosts, `cursor.sh`, `*.cursor.sh` and `downloads.cursor.com`. Cursor cells get their own list ([Cursor](#cursor)).
- **Limit:** a host-name list cannot block one path of a shared host. github.com, raw.githubusercontent.com and huggingface.co stay open because tasks download from them; the audit of captured requests covers fetches of benchmark sources there.

## Repo tasks and delivery arms (internal-task)

**The five harnesses run gstack-native repo tasks through agents.py, and a job's `delivery` kwarg picks one delivery arm per cell. A job without the kwarg runs exactly as before.**

- **Repo tasks:** `bun scripts/frontier-harbor/materialize.ts repo --src tasks/repo/<set>/dev --out <run>` reuses gstack-laneb's native materialization (separate offline verifier, `/work` restored as the artifact) without the Lane B runtime layer, and writes `kinds.json` for the kwarg.
- **The preregistration:** `repo_tasks` (`dir`, `cards` with a review and a ship card, and optional `card_sha256`, `placebo` and `placebo_sha256`) in place of `task_list`. Every cell names its `arm`, a model and harness may have one cell per arm, a cell's `tasks` may be `{ "ids": [...] }` (such a cell can't be in a stage), and there is no kept sample. plan.ts writes the kwarg into each Harbor job from it and the run root's `kinds.json`, and vm-run.sh runs `materialize.ts repo` in place of `tb21`, so `--tb21` is not needed.
- **The kwarg:** `{"arm": "hook", "cards": {"review": "harnesses/routes/gstack-cards/review.md", "ship": "harnesses/routes/gstack-cards/ship.md"}, "card_sha256": {...}, "placebo": "harnesses/routes/placebo.md", "kinds": <kinds.json>}`. The cards, the gstack line each one quotes and their extractor: [harnesses/routes/gstack-cards/](../../harnesses/routes/gstack-cards/README.md).
- **Arms:** none (nothing written; gstack must be absent), skill (gstack's own install at the pinned commit, unattended, plus one told sentence per host; Pi's is "manual install, not a gstack route"), hook (the card on request 1 and every tool follow-up), startup (the card in the harness's global startup file), placebo (the hook route carrying placebo.md).
- **Outside /work:** every delivery and skill file. A route that could only write into the workspace is refused: OpenClaw startup is "can't run" (HE-DELIVERY-004).
- **Before ready:** each route's health checks run at setup or right before the agent command, and a failure stops the trial before the agent starts (HE-DELIVERY-005). A gstack skill file in a control arm refuses the trial (HE-DELIVERY-006).
- **Per harness:** `python3 scripts/frontier-harbor/delivery.py plan <harness> <arm> <kind> <card>` prints the plan with the pinned file and line each route rests on; `delivery.py cant-run` prints the refusals.
- **Keyless smoke:** `bash scripts/frontier-harbor/delivery-smoke.sh <out> [--local]` runs every harness and arm against `fake-upstream.ts --tool-call`, which answers the first agent request with one shell tool call so each session sends a follow-up. `--local` is for a machine without nftables fib inet support (agent phase only, verifier off).

## gstack from the offline bundle on Terminal-Bench 2.1 (internal-task)

**A `gstack_delivery` preregistration installs gstack 1.104.0.0 from one offline bundle into each installed and told trial's task container, and runs gstack's own setup there, as a user would. A run without the block runs exactly as before.**

- **The bundle:** `bash scripts/frontier-harbor/gstack-bundle.sh <out>` builds it once on the controller (gstack at `delivery-pin.json` `bundle.commit` with its built files, and Bun 1.4.2). `python3 scripts/frontier-harbor/delivery.py verify-bundle <tgz> <receipt>` checks its content digest against `bundle.content.sha256`. `scripts/ubicloud/run-shard.sh --gstack-bundle <tgz>` uploads it, and `vm-run.sh --gstack-bundle` checks it before any lease. A shard with only none cells is refused it.
- **The preregistration:** `"gstack_delivery": { "install": "bundle", "kind": "build-check", "workspace_git": true }`, every cell a Hermes or OpenClaw cell whose `arm` is `none`, `installed` or `skill` (the told arm). plan.ts gives each job the delivery kwarg and, with `workspace_git`, egress.py's git setup (HE-FRONTIER-016).
- **In the trial:** agent setup probes the container for gstack, uploads and unpacks the bundle under `/opt/gstack-bundle`, runs `./setup --host <harness> --no-browser` as the agent user and requires gstack's own status to report its skills visible and its start hook active, at setup and again at launch (HE-DELIVERY-005). Its logs land in the trial's `agent/gstack/`.
- **Per trial, in to-trials.ts:** `frontier.gstack_delivery` records the served model of each OpenAI answer, the git setup, the web tools offered and the delivery's health checks. The infra classes `model_mismatch`, `workspace_git`, `gstack_install_failed`, `gstack_contaminated` and `web_tool_offered` take the trial out of the scored rows.
- **Keyless checks:** `python3 scripts/frontier-harbor/gstack-bundle-images.py --bundle <tgz> --out <json>` runs the bundle's setup on every pinned task image with no network. `vm-run.sh --fake-upstream --uncounted <reason> --gstack-bundle <tgz>` on `docs/benchmarks/2026-11-26-gstack-cheap-model/install-check-prereg.json` runs every arm through Harbor.
- **What the model sees:** gstack-fingerprints.json (gstack-fingerprints.ts) holds gstack's own setup output per host at the pinned commit, and audit.ts measures each trial's exposure against it.
- **Analysis and the half-way look:** analyze.ts with a `frontier-harbor-gstack-analysis/1` spec reports the gstack lift per model and the lift difference against each frontier model. `bun scripts/frontier-harbor/interim.ts --results <dir> --spec <installed spec> --spec <told spec> --look-at <N> --gstack-reads <audit json>` is the preregistered look: it reads finished and journaled trials, refuses without the clean-arm audit of every no-gstack trial, and prints only the stop or continue decision per cell (the numbers stay in interim.json).

## A lost VM

**A shard's finished trials survive losing its VM and its controller together: each one's record is in the mirror before `finish()` runs.**

- **The journal:** while Harbor runs, `vm-run.sh` runs `to-trials.ts journal` every 60 s. It appends one row per newly finished trial to `<out>/trials.journal.jsonl`: the record `convert` would write (cell, task, attempt, grade, reward, timings, meter id and usage, the effort check read from the capture), the time, and the usage log's running total. A trial waits for a later pass until the usage log holds a line for every request it captured; once it finished more than the proxy's 15-minute upstream deadline ago it is journaled anyway, flagged with `frontier.unmetered_requests`, and `convert` flags it the same way. A trial whose capture hit the proxy's 256 MiB cap stops counting requests at the cap, so it always waits for that deadline. `finish()` stops it and writes `trials.jsonl` as before.
- **The mirror** (`run-shard.sh --replicate-to`, every 20 minutes) leaves out every `proxy-capture/` directory (request bodies) and `results/run/` (Harbor's job tree), and carries the journal, `proxy-usage.ndjson`, the ledger and `attestation.json`. It is packed: `<replicate-to>/<shard>/results.tar.zst` and `smoke.tar.zst` (`.tar.gz` without zstd), each renamed into place whole, beside `shard-vm.json` and the logs. Inside it, each finished trial's `work/repo` and `work/remote.git` are replaced by `harbor/artifacts/work-git/` ([work-git.sh](work-git.sh) `pack`): git bundles of the new commits against the task's `environment/work.tar`, the refs, HEAD and reflogs, and one binary diff of what was left uncommitted, checked by a rebuild before it is written. A trial whose trees cannot be packed keeps its raw trees, with a line in `lane.log`. A trial whose `work/` path, `work/repo` or `work/remote.git` goes through a symlink is neither packed nor copied, with a WARNING in `lane.log` ([docs/ubicloud.md](../../docs/ubicloud.md)). To get a trial's trees back: `bash scripts/frontier-harbor/work-git.sh rebuild <trial>/harbor/artifacts/work-git tasks/repo/<suite>/<split>/<task>/environment/work.tar <out>` (its `base.sha256` names the base and refuses any other); files git ignores, such as `__pycache__`, are listed in `repo.ignored`, not kept.
- **Size:** about 1.7 KB a journal row, 0.3 MB for a 3 x 52 shard. The shard's whole mid-run mirror stays under 5 MB plus the smoke's 3.3 MB (internal-task's main-stage shards held at most 27 KB a trial outside `trials/`).
- **Recover:** `bun scripts/frontier-harbor/to-trials.ts recover --mirror <replicate-to>/<shard> --out <new dir>`. It writes `recovery.json` (counts, the usage log's spend against the recovered records' spend, and `spend.debit` for any residual charges using `recovery-scope.json`) and `trials.jsonl` (one record per journaled trial that the mirror's `trials.jsonl` does not already hold, each with `frontier.recovered: { from: "mirror", journaled_at, debit_id? }` and `paths: {}`). It needs nothing from the VM or `--dest`, and unpacks `results.tar.zst` or `.tar.gz` itself; to read the replica by hand, `tar -C <dir> --zstd -xf <replicate-to>/<shard>/results.tar.zst`.
- **Then:** `ubi-runner.sh down <vm>` (from `vm-map.jsonl`), keep `recovery.json` beside `trials.jsonl`, and rerun the shard in a fresh output directory with `--done <new dir>/trials.jsonl` (and the mirror's `trials.jsonl` when an earlier stage wrote one); `vm-run.sh` refuses to resume into a directory with `recovery.json` or metered `trials.jsonl` without `ledger.sqlite`. Those trials do not run again, and both their spend and any residual debit in `recovery.json` count against the rerun's lease.
- **Not recovered:** a trial still running at the last mirror, or one that finished less than a minute before it or was still waiting for a usage line. Its spend is in the mirror's usage log and ledger, and `recovery.json` reports it as spend in no recovered record. A recovered record has no Harbor directory or capture, so the contamination audit cannot read that trial.

## Cursor

**One clean-room Cursor CLI cell on Opus 5.5: the pinned package installed in the task container, one headless turn, every Cursor value from public sources.**

- **Class:** `FrontierCursor` (agents.py) on Harbor's `BaseInstalledAgent`. Harbor 0.24.0's own `cursor_cli.CursorCli` is not used or subclassed: it installs from the moving `curl cursor.com/install`, reads `CURSOR_API_KEY` from Harbor's environment and parses stream records our clean-room rebuild removed.
- **Sources:** only harnesses/cursor's `pin.json`, `cli-help.txt` and `config/cli-config.json`, whose sources are Cursor's public docs, the CLI's `--help` and `--version`, and what the CLI did at run time with no key ([harnesses/cursor/README.md](../../harnesses/cursor/README.md), "Clean-room rebuild" and "Harbor codegen cell"). Nothing comes from the CLI's JavaScript.
- **Install:** as root: curl the pinned package from `downloads.cursor.com`, check its sha256, unpack to `/opt/frontier-cursor`, check the launcher's sha256, then `agent --version` must print `2026.11.05-86047df` (HE-FRONTIER-002).
- **Turn:** `agent -p --output-format stream-json --force --trust --workspace "$PWD" --model 'claude-opus-5-5[effort=high,fast=false]' --disable-auto-update -- "$instruction"`, HOME `/tmp/frontier-cursor/home` holding our `cli-config.json` and a `hooks.json` (`postToolUse`, `postToolUseFailure`).
- **Before the turn:** the instruction files Cursor's docs say it loads (`AGENTS.md`, `CLAUDE.md`, `.cursor`, `.agents`, `.claude`, `.codex`, `.cursorignore`) are listed. One in the fresh HOME stops the trial (HE-CURSOR-004). One in the task's own tree is recorded, since every harness sees the task's files.
- **Key:** `vm-run.sh` keeps `CURSOR_API_KEY` as an unexported shell variable and writes it to a 0600 file under `~/.frontier-harbor`, outside `--out`. Only Cursor jobs get its path (`cursor_key_file`). FrontierCursor uploads it into the task container, and the turn's shell reads and deletes it before the CLI starts. It is never in argv, a job config or Harbor's environment. stdout and stderr are redacted line by line, and after the records are written `scripts/cursor/key-scan.ts` scans `--out` (exit 5, HE-CURSOR-003).
- **No key:** a counted Cursor shard without `CURSOR_API_KEY` exits 2 before installing anything. With `--fake-upstream` no key file is written, so each Cursor trial stops at agent setup with HE-CURSOR-002 before any agent command runs in its container.
- **Shards:** a counted shard with Cursor cells holds Cursor cells only (exit 2 otherwise). A Cursor-only shard starts no proxy, broker or lease.
- **Egress:** `egress:CursorBlocklistDockerEnvironment` with `egress-sidecar/blocklist-cursor.txt` (pin.json `egress.cursor_cells`): the base list without `cursor.sh`, `*.cursor.sh` and `downloads.cursor.com`, plus Cursor's Tab and codebase-search hosts (`api3`, `api4`, `*.gcpp`, `repo42`). Reachable: `api2.cursor.sh`, the `api5.cursor.sh` agent hosts and `downloads.cursor.com`.
- **Records:** `to-trials.ts` reads `agent/cursor-status.json` (the documented stream-json records: init model, tool calls, result). Usage is null, `effort_flag` is `unchecked` (no capture, no effort field in the stream), and `frontier.cursor` keeps the cost label and the turn's own window. `started_at` and `ended_at` are the Harbor trial window that `scripts/cursor/usage-export.ts` attributes the usage export by.
- **Cost:** per cell, from the account's usage export, unreconciled, never in the rankings.
- **Web tools:** web fetch is denied (`WebFetch(*)`), web search has no documented off switch. `web-tools-check.ts` reports "web tools not disableable (documented), audit applies". `audit.ts` reads `agent/cursor-stream.jsonl` (capture `cursor-stream`), and `bun scripts/cursor/web-tool-audit.ts <results>/trials.jsonl` reads the hook log.

### Checks

- **Keyless:** `install-check.sh` runs a `cursor-opus` cell. It passes when the trial stopped with HE-CURSOR-002, recorded `cursor_api_key: absent` and ran no agent command (no `cursor_version`, no `container_logs_entries`). Its `effort_flag: "unchecked"` does not fail the check; any other effort flag, on any cell, does. Nothing contacts Cursor.
- **Keyed one-trial smoke** (paid on Cursor's side, not run by this PR): on a bootstrapped Ubicloud VM, with `CURSOR_API_KEY` set in that shell only:

  ```
  bash scripts/frontier-harbor/vm-run.sh --prereg scripts/frontier-harbor/cursor-smoke-prereg.json --name cursor-smoke \
    --lease-usd 1 --out ~/cursor-smoke --tb21 ~/terminal-bench-2-1 --uncounted "internal-task Cursor keyed one-trial smoke"
  bun scripts/cursor/web-tool-audit.ts ~/cursor-smoke/trials.jsonl
  bun scripts/frontier-harbor/audit.ts --results ~/cursor-smoke --allow-no-markers  # or pass --markers <json> / set HE_AUDIT_MARKERS
  ```

  Pass: exit 0, the key scan prints clean, the trial's `cursor-status.json` has `model_ok: true` and `success: true`. The lease is nominal: no Cursor call goes through the proxy.

### Gaps

- **Hosts per trial:** the Harbor sidecar logs no host decision, so the hosts a keyed trial reached aren't recorded per trial.
- **Mid-run mirror:** the key scan runs after the records, so a mirror taken mid-run is not scanned. stdout and stderr are redacted at the source.
- **Context window and max output:** set by Cursor's backend, not visible without a proxy capture. Declared in `harness_settings.json`.

## A second task source: SWE-rebench July 2026

- **What:** the 111 tasks of the Harbor dataset `ibragim-badertdinov/swe-rebench-07-2026@2026-07`: real GitHub issues from July 2026 in Go, Java, Python, Rust and TypeScript, each graded by the repository's own tests.
- **Pin:** [pin-swe-rebench-07-2026.json](pin-swe-rebench-07-2026.json). The dataset lives in the Harbor hub's package registry, not a git repository, so the pin records the dataset version's content hash and each task's (which equals its `treeDigest`), each Dockerfile's base image by registry digest with its compressed size, the shared order (seed `fable52-diagnosis-2026-11-14`) and the licences (CC BY 4.0 for the dataset; each repository keeps its own).
- **Choosing it:** a preregistration whose top-level `task_list` names the pin runs these tasks. Cell ranges index its order. Kept cells are refused, and every cell's own `task_list` must name the same source. Harness pins, model limits and the blocklist mechanics still come from pin.json.
- **On the VM:** `vm-run.sh --tasks-src <dir>` (vm-shard.sh passes `~/swe-rebench-07-2026`) fetches the shard's tasks with `swe_rebench_fetch.py` by content hash, or checks a copy already there, then `materialize.ts swerebench` pins each Dockerfile `FROM` line to its digest, appends the pin's `image_build` steps and sets the verifier env. A changed task, image or step is refused.
- **Python prefetch:** 44 of the 111 images have no `python3`, so the verifier's log parser runs under `uv run`, and uv tries to download CPython 3.13.5 from github.com, which the blocklist refuses. For those 44, the pin's `python_prefetch` step installs that exact CPython with the task's own uv 0.7.13 at image build time, when the network is open. Every verifier runs with `UV_PYTHON_DOWNLOADS=never`, so a verifier that still tries to download fails loudly. The blocklist stays on for the agent and the verifier.
- **History scrub:** the images ship with the repository at the base commit, but each keeps `.git/ORIG_HEAD` naming a later upstream commit. The pin's `history_scrub` step (pinned by sha256, run after the prefetch) checks out the base commit detached, removes every remote, ref, tag and stash, `ORIG_HEAD`, `FETCH_HEAD` and the reflog, and runs `git gc --prune=now --aggressive`. The build fails unless HEAD is the base commit and nothing outside its history is reachable. `swe-rebench-history-audit.sh` checks an image: refs, reflog, objects outside the base commit's history, and whether one added line of the reference fix is anywhere in the object store.
- **Blocklist:** jobs run in `egress:SourceBlocklistDockerEnvironment` with `{ "task_source": "swe-rebench-07-2026" }`. It is the same sidecar with pin.json's list plus GitHub, Hugging Face, swe-rebench.com and the Harbor hub's storage host, each with its reason in the pin. Package registries stay reachable.

## QM

QM (yc-software/qm, pinned in `harnesses/qm/pin.json`) is a service, not a CLI, so it runs differently from the other harnesses (`agents.py` `FrontierQm`, `qm_harbor.py`):

- **Where things run.** Postgres and QM core run as two containers on the VM, inside the task container's network namespace. QM's own exec daemon runs inside the task container, so every command QM runs lands in the container the verifier grades.
- **No Docker socket for core.** Core's docker CLI is `qm-docker-shim.sh`, which maps the few calls QM makes to the task container. `qm-call.mjs` makes signed admin calls and the turn from inside core. Its `inspect` command handles both formats from QM's `src/sandbox/local-sandbox.ts`: the JSON array `[running, image, CapDrop]` used at the current `d700336b` pin and `yc-software/qm` `main` (verified at `3c8cb9fa`), and the older space-separated `true|false <image_id>` format used at `77024e79`. Because QM core shares the task container's network namespace, QM job writers (`week.ts` via `WeekDockerEnvironment` and `scripts/mcp-at-scale` via `listing-map.ts` / `run.ts`, plus any other QM planner passing `cap_drop: ["CAP_NET_RAW"]` to `egress.py`'s `BlocklistDockerEnvironment` or `CapDropDockerEnvironment`) drop `CAP_NET_RAW` on the QM task container while non-QM harnesses keep Harbor's default capabilities unchanged. Before Postgres or core starts, `FrontierQm._qm_start` inspects Docker `HostConfig.CapDrop`, `Privileged`, and `CapAdd`, confirms `CAP_NET_RAW` (bit 13) is cleared in the task container's `/proc/self/status` `CapBnd`, records both in `install_checks`, refuses to start if `NET_RAW` is retained (`HE-QM-002`), and mounts `task-capdrop.json` read-only beside the shim at `/opt/he-qm/task-capdrop.json`. The shim reads that read-only file first (falling back to `$HE_QM_SHIM_STATE/task-capdrop.json` in standalone tests) and defaults to `null` when absent or invalid so QM refuses any task container that retains `NET_RAW` (`tests/frontier-harbor-qm-shim.test.ts`).
- **Models.** Opus 5.5 on the proxy's Anthropic route, GPT-6.1 Sol and GPT-6.2 Sol on its OpenAI route, Gemini 4 Carbon through a QM custom provider on the proxy's OpenRouter route (QM has no Gemini-native provider), and particle-1 through a QM custom provider on the proxy's Particle route. From QM 77024e79 a custom provider on a private network address is refused unless the deployment lists its origin, so on a custom-provider route core's environment sets QM's operator setting `PRIVATE_NETWORK_ALLOWED_ORIGINS` to the proxy's origin (an MCP-at-scale cell also lists its catalog host's origin). Any other model is refused (HE-QM-001 in `qm_harbor.py`, HE-FRONTIER-012 in `plan.ts`).
- **Settings.** Effort high through QM's org runtime. Housekeeping stays at QM's shipped default: Haiku 5.5 for utility calls and Sonnet 5.5 for session titles on Opus, GPT-5.6 Luna on Sol, the cell model on a custom provider (Carbon, particle-1). Setup checks that every title model QM's source names at the commit is allowed in the trial's proxy slot, and that QM's model registry at the commit has an Anthropic or OpenAI cell model. GPT-6.2 Sol is in the registry at the 77024e79 pin but not at the older 90e4ced7. pin.json carries one GPT-6.2 Sol row with no harness restriction, shared with the MCP-at-scale Codex cells, and `harnesses.qm.models` lists it. The task goes to QM as a person's message (`origin: {kind: "human", messageTs}` on POST /v1/turns, `qm-call.mjs`), because QM treats a turn with no origin as an automated caller, which changes its memory, screening, approvals and author checks. At the pin, a keyless run sent the model byte-identical requests either way. The command policy has no rules, so a headless turn never stops for approval. QM's budget is off and the ledger lease caps spend.
- **Secrets.** The per-trial token goes to core alone, through a 0600 env file deleted once core starts. The task container gets no QM credential, and core's log is redacted.
- **Check.** `qm-install-check.sh` runs one keyless trial per model against the fake upstream, plus the ZDR, web-tools and canary checks, and writes `install-check-qm.json`. `--prereg <cells file>` runs a file whose every cell is a cell of `install-check-qm-prereg.json` (it can only drop cells, and may set `harness_versions`); the ZDR check then covers that file's OpenAI cells, and the report's `qm` field names the QM release the file selects. On the counted Ubicloud path, a shard of QM cells takes this check as its smoke and as its `--install-check` lane (`scripts/ubicloud/vm-shard.sh`), so the web-tools check finds QM's captures, and `run-shard.sh --zdr-gate` takes its results directory (it reads `install-check-qm.json`). A shard can't mix QM cells with another harness's, because QM's check runs only its own cells. One metered trial each on Opus 5.5, GPT-6.1 Sol and Gemini 4 Carbon (`install-check-qm-smoke.json`, $0.18 in all) showed the real providers accept QM's requests, including Carbon's top-level `reasoning_effort` and replayed `reasoning_details` on OpenRouter; particle-1's live check is the paid MCP-at-scale QM pilot (Amendment 6). Unit tests: `tests/frontier-harbor-qm.test.ts`.

## The week run

The always-on-engineer run (internal-task) gives one agent a week of real tickets on one repository, in order, keeping what it learns. `week.ts` runs one shard of a `frontier-harbor-week/1` preregistration (`week-plan.ts`): each week-run is one cell (harness, model, arm) on one window, one Harbor job per ticket, with the repository's folder and the agent's whole home folder bind-mounted from the VM and kept between tickets. Before each ticket it resets the repository to the team's code at that ticket's base from the window's git bundle, keeps the agent's memory files by a fixed rule, and writes the ticket's instruction (the same opening sentence and background-folder sentence for every arm, feedback on the last ticket, the ticket, and the arm's told line). A plan with `all_in_stop_usd` runs in two phases (`--phase look`, then `--phase rest --resume --go <go.json>` from `week-plan.ts go`) with a `--halt-file` stop, and `week-pull.sh` copies each ticket's backup tarball off the VM as it finishes. The header of `week.ts` and [docs/errors.md](../../docs/errors.md#the-week-run) list every step and stop code.

- **Arms.** plain, plain-told, gstack, gbrain and both on Claude Code 2.1.322, Codex 0.172.0 and Gemini CLI 0.68.0, plus plain only on QM as shipped (`week_arms.py`, `pin-week-eng-2026-12.json`). gstack and gbrain install from offline bundles every ticket; the container's network refuses every package registry, forge and CDN mirror for the whole trial (`pin-week-eng-2026-12.json` egress). Bounded offline ticket containers export `GSTACK_OFFLINE=1` and `GSTACK_DEADLINE_EPOCH=$(( $(date +%s) + <timeout_s> ))` and run the agent in its own session/process group (`agent.pgid`) at launch; ticket-1 `gbrain`/`both` setup runs `gbrain embed --stale --yes` strictly after `gstack-gbrain-sync.ts --code-only` with a fail-closed >=95% embedded-chunk coverage gate (`HE-WEEK-006`), keeps Gemini CLI GBrain config in `$GEMINI_HOME/GEMINI.md` with `/GEMINI.md` in `.git/info/exclude`, and post-ticket collection tears down any surviving agent process group or orphaned `gbrain serve` child (`SIGTERM` then `SIGKILL`) before running `gbrain transcripts archive run --embed --quiet-minutes 0` and `gbrain stats`.
- **Accounting.** One metering lease per week-run; every model and embedding call goes through it. `week-plan.ts` exposes Wave 3 12-ticket lease defaults (`WAVE3_WEEK_LEASE_DEFAULTS`, `defaultWeekCellLease`, `applyWave3LeaseDefaults`, `leaseSizingWarnings`, and `week-plan.ts size`), with Opus 5.5 calibrated after the token-aware proxy reservation fix and initial Gemini 4 Neon sizing estimates.
- **Failures.** An infra or model error reruns the ticket once from the state after the previous ticket; a second failure ends the week-run with the remaining tickets marked incomplete (HE-WEEK-008). A proxy lease refusal or spend stop ends the week-run at once (HE-WEEK-009). A provider safety filter ends the attempt as `safety_stop` (not rerun), and a QM restart port or container conflict stops that ticket as `harness_error` (HE-WEEK-011, not rerun; the week-run continues with the next ticket).
- **QM.** Wired as `FrontierQmWeek` (`agents.py`, `qm_harbor.py`, `qm-docker-shim-week.sh`, `qm-week.Dockerfile`), plain arm only. Each week-run keeps Postgres's data folder, core's `/data` and QM's 0600 secrets in `<week-run>/qm-state/` on the host, replays every ticket as the next human-origin turn in one DM thread at `thinkingLevel: high`, bakes Node 24 into the task image at `/opt/he-qm-node/bin/node`, and waits 240 s (`QM_MEMORY_WAIT_SEC`) after each completed turn for QM's shipped memory capture.
- **Keyless smoke.** `tests/fixtures/week-standin/` holds a three-ticket stand-in window built from pallets/itsdangerous and its smoke preregistration; `week.ts run ... --fake-upstream --uncounted <reason>` runs it against `fake-upstream.ts --tool-call --fake-run`.

## Context arms

A cell's `context` block, `{ "arm": "plain" | "fold" | "api", "budget": 32000 | 64000 }`, squeezes the model's window so each request carries at most `budget` input tokens (`context_arms.py`). Every arm runs with a window of the budget plus a 16,000-token output cap and that output cap.

- **plain:** the harness's own context handling (OpenClaw, Claude Code or Codex), nothing added.
- **fold (OpenClaw only):** `context-arms/he-fold`, a context engine that owns compaction. When OpenClaw's budget check asks it to compact, it replaces the oldest tool outputs with short digests, each with an id, and the model can read one back with `unfold(id)`. The outputs of the last 2 tool-calling steps stay whole. If OpenClaw asks again before a request went out, it hands over to OpenClaw's own compaction.
- **api (OpenClaw only):** `context-arms/he-ctxapi`. Past 85% of the budget, tool outputs carry a one-line cue, and the model can call `context_compact(summary, keep_recent)`. OpenClaw has no call to re-assemble the current turn on demand, so the plugin applies a staged compaction by making the next step's budget check fail before anything is sent. If the model never calls it, OpenClaw's own compaction runs. The audit fails a trial whose request carried the placeholder that forces the check.
- **OpenClaw version:** an OpenClaw context cell needs `harness_versions.openclaw` set to a release in `pin.json` with `context_engine: true` (2026.11.12), so every arm runs the same OpenClaw.

Errors, each stopping the trial before the agent starts:

| Code | What happened | Fix |
|---|---|---|
| HE-CONTEXT-001 | the cell's context block names an arm, budget or harness the arms don't take | use an arm and budget the message lists, on a harness the arm runs on |
| HE-CONTEXT-002 | a plugin file couldn't be written, or `openclaw plugins inspect <plugin> --runtime --json` didn't show the engine and its tool loaded; the error carries the last 300 characters of its stderr | run that inspect command in the task container and read the error |
| HE-CONTEXT-003 | the installed `openclaw --version` isn't the job's version | set `harness_versions.openclaw` to a pinned release with `context_engine: true` and read the install log |
| HE-CONTEXT-004 | `d1-tasks.ts --check`: the run's task list isn't what d1-tasks.ts builds from its source | rerun `bun scripts/frontier-harbor/d1-tasks.ts` and commit the result |

`context-audit.ts` reads each trial's proxy usage lines and captured requests: the largest agent-loop request against its budget (a request over it is a budget breach), and the counters that show the arm's part ran. `--pilot-check` is the per-arm pilot gate. `d1-analyze.ts` is the frozen analysis.

## Known gaps

- **Prices:** plan.ts prices every cell from runner/pricing; a model with no row there cannot be planned.
- **OpenClaw:** Harbor's class names Node 22, which OpenClaw 2026.10.6 refuses, so agents.py runs it on Node 24 (newest 24.x at install, recorded per trial).
- **mini-swe-agent:** Harbor installs the newest LiteLLM unpinned; agents.py pins `litellm[mcp]==1.108.2`, because that LiteLLM's Anthropic path imports `mcp` without declaring it.
- **Codex window: 872,000, not 1,050,000.** Codex 0.165.0 takes the smaller of `model_context_window` and the catalog's `max_context_window` (`codex-rs/models-manager/src/model_info.rs:19-27`), which is 872,000 for GPT-6.1 Sol and GPT-6 Astra (`codex-rs/models-manager/models.json`). Only a custom `model_catalog_json` lifts it, and a custom catalog also changes Codex's prompt, so we keep the shipped catalog and set 872,000 (pin.json `harnesses.codex.max_context_window`). Codex sends no output cap, so the proxy injects 128,000.
- **Harbor's dependencies:** pinned by version and hash in harbor-requirements.txt (uv 0.13.4, Python 3.12, wheels only). vm-run.sh checks the file's sha256 against pin.json before installing.
- **Particle host:** the egress blocklist does not list `api.particle.ai`. A container holds no Particle key, so a direct call has no credential, but it would not be refused by the sidecar. Adding the host changes the blocklist every cell runs under, so it is left for its own pin change.
- **OpenRouter host:** the same holds for `openrouter.ai`. No container holds an OpenRouter key.
- **QM:** tested keyless only on root, glibc task images. A task whose default user can't write /root, or a musl (Alpine) image where nvm's Node won't run, is untested. qm-docker-shim.sh refuses docker subcommands it doesn't know, so a long real run may find one more it needs.
