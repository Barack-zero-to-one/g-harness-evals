# Reproduce and inspect: 2026-12-openclaw-2026-12-10-astra

The [report](report.md) stays as published; the verification recipe and raw data archive behind it are linked here.

## Rebuild the published numbers

```sh
bun run verify -- --run 2026-12-openclaw-2026-12-10-astra
bun scripts/scoreboard/paired-cost.ts --check
bun scripts/scoreboard/build.ts --check
bun scripts/scoreboard/build-site.ts --check
```

<!-- data-archive:start (generated from docs/archive/index.json by scripts/archive/raw.ts link) -->
## Data archive

- **Raw trial data (private):** [openclaw-2026-12-10-astra-refresh-2026-12.manifest.json](https://github.com/garrytan/harness-evals/releases/download/raw-openclaw-2026-12-10-astra-refresh-2026-12/openclaw-2026-12-10-astra-refresh-2026-12.manifest.json), sha256 `348742b65f72af42c47cb69b06cbacca29ed04ed4dcbba15ef93d4a25b330e8e`. 18,697 files, 742.7 MB compressed in 1 part, covering all 6 counted shard stages (Half 1 and Half 2: s01-openclaw, s02-qm, s03-codex; 468 trials on openai:gpt-6.3-astra at reasoning_effort=high across 52 public Terminal-Bench 2.1 dev tasks), proxy captures, ATIF/agent trajectories, grader outputs, all 6 shard ledgers plus local API preflight receipts, merged receipts, scan-verifier outputs, safety-stops and silent-refusal reconciliation, and contamination audit. Keys, tokens, sealed material and personal data were stripped before upload; the manifest lists what was removed. Private because raw transcripts and proxy captures carry harness vendors' system prompts, full provider responses, and shard billing ledgers, which are not ours to publish.
- Format and how to check a download: [raw-archive.md](../../raw-archive.md).

<!-- data-archive:end -->
