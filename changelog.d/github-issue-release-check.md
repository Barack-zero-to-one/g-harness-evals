### Added

- **The November model shootout's GitHub issues are now checked for downloads of a later release.** Two Opus 5.5 passes and one Fable 5.2 pass had used one. They keep their passes. The report shows Opus at 64.5% as scored and 63.6% if they count as fails, and Fable at 69.2% and 68.7%. No label changes. Most Gemini 4 Carbon and Grok 4.7 tries have no saved transcript, so for those two we don't know.
- The 2026-12-23 correction now gives the result of the answer-key check on our 13 other Terminal-Bench studies. Nothing more needs correcting in what we could read. The regression canary's 1,224 November tries on gstack have no saved transcript.
- `scripts/frontier-harbor/release-fetch-audit.ts` takes `--packages <file>`, the package names from each project's own manifests. Without it, the check missed a project that publishes under another name than its repository's.

### Fixed

- The website's comparison table marks the six shootout rows corrected on 2026-12-23 and shows their first-published figures.
- `docs/benchmarks/2026-11-04-matrix-mu/report.md` points to its correction of 2026-11-09.
