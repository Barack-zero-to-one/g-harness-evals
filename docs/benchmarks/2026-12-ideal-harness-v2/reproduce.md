# Reproduce and inspect: 2026-12-ideal-harness-v2

The [report](report.md) stays as published; the verification recipe and raw data archive behind it are linked here.

## Rebuild the published numbers

```sh
bun run verify -- --run 2026-12-ideal-harness-v2
bun scripts/scoreboard/build.ts --check
bun scripts/scoreboard/build-site.ts --check
```

<!-- data-archive:start (generated from docs/archive/index.json by scripts/archive/raw.ts link) -->
## Data archive

- **Raw trial data (private):** [ideal-harness-v2-2026-12.manifest.json](https://github.com/garrytan/harness-evals/releases/download/raw-ideal-harness-v2-2026-12/ideal-harness-v2-2026-12.manifest.json), sha256 `b3b68d967076d34e3daf5e998f7cbfc53e5921695de2de7edce3fc64e9842454`. 5,738 files, 232.1 MB compressed in 1 part, covering all 6 counted shard stages (Half 1 and Half 2: s01-opus, s02-neon-a, s03-neon-b; 288 trials on Pi 1.5.0 across Claude Opus 5.5 and Gemini 4 Neon on 18 public Terminal-Bench 2.1 tasks at pinned high effort), proxy captures, Pi session trajectories, ideal-exposure logs, verifier outputs, all 6 shard ledgers plus preflight and aborted s01-opus startup receipts, merged receipts, refusal audit, and contamination audit. Keys, tokens, sealed material and personal data were stripped before upload; the manifest lists what was removed. Private because raw transcripts and proxy captures carry harness system prompts, full provider responses, and shard billing ledgers, which are not ours to publish.
- Format and how to check a download: [raw-archive.md](../../raw-archive.md).

<!-- data-archive:end -->
