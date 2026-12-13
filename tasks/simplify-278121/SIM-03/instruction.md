# SIM-03: Fix nested .kestrelignore glob exclusion regression in kestrel-build

Fix `isIgnored(filePath, rulesByDir)` in `src/ignore.ts` so ignore patterns defined in nested subdirectories (e.g. `packages/app`) apply to files under that subdirectory (not only root-level rules). Run `unit_tests`, commit, get `light` review on HEAD, publish release, and finish.
