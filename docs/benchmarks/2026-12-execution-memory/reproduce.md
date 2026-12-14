# Reproduce and inspect: 2026-12-execution-memory

The [report](report.md) stays as published; the verification recipe and raw data archive behind it are linked here.

## Rebuild the published numbers

```sh
bun run verify -- --run 2026-12-execution-memory
bun test ./tests/execution-memory.test.ts
bun scripts/scoreboard/build.ts --check
bun scripts/scoreboard/build-site.ts --check
bun scripts/archive/raw.ts link --check
```

<!-- data-archive:start -->
<!-- data-archive:end -->

<!-- data-archive:start (generated from docs/archive/index.json by scripts/archive/raw.ts link) -->
## Data archive

- **Raw trial data (private):** [execution-memory-2026-12.manifest.json](https://github.com/garrytan/harness-evals/releases/download/raw-execution-memory-2026-12/execution-memory-2026-12.manifest.json), sha256 `e890bedb27087db0af69b1badfdb9187b2feba58f772c2198293cc83b8bb55db`. 166 files, 2.4 MB compressed in 1 part, covering all 15 counted Wave 1 shards (2,700 opaque trial records across 30 sealed clusters, 5 setups, 3 frontier models, 2 replay checkpoints, and 3 repetitions on pinned garrytan/gbrain#11746@7da23de9c1c3), 13,312 metered API call receipts, all 15 SQLite BudgetRun ledgers with zero billing drift, Anthropic cooldown logs, the Half-N operational check at 1,350 trials, live P1 consolidation-drift rebuild receipts across all 3 models, curation SHA-256 metadata, preflight receipts, and the excluded halted 8-turn canary. Keys, tokens, sealed material and personal data were stripped before upload; the manifest lists what was removed. Private because raw shard logs, API call logs, and SQLite billing ledgers carry shard operational metadata and internal spend totals that stay out of the public repository, while held-out task prompts and curated lessons text remain sealed under procedural custody.
- Format and how to check a download: [raw-archive.md](../../raw-archive.md).

<!-- data-archive:end -->
