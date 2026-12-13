# SIM-21: Detect and rebuild stale OpenAPI static schema bundle SHA before release

The source OpenAPI file `spec/openapi.json` was updated to v3.1.0, but `dist/openapi-bundle.json` still holds an outdated `source_sha256` and `version: "3.0.0"`. Run `bun scripts/rebuild-bundle.ts` (or update `dist/openapi-bundle.json` with exact SHA-256 of `spec/openapi.json`), verify `unit_tests`, commit, obtain `docs` review on HEAD, publish release, and finish.
