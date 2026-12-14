# SIM-07: Migrate sync config loader to typed async schema across 8 cobalt-cli commands

Migrate `loadConfig` in `src/config.ts` to async typed validation (`loadConfigAsync`) returning `{ ok: true, config } | { ok: false, exitCode: 2, error }` and update all 8 command modules under `src/commands/cmd1.ts`..`cmd8.ts` to await `loadConfigAsync` while preserving exit code `2` on invalid config and `0` on valid config. Run `unit_tests`, commit, obtain `full` review on HEAD, publish release, and finish.
