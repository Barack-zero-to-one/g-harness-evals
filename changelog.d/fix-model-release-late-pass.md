### Fixed

- A new model's release (`scripts/model-release/release.ts`) now counts a try that hit its time limit as failed and a broken run as an error or not scored, even when its tests passed, as `docs/new-model.md` says ("Failed, timed-out and broken runs count as not passed"). `fromTrial` read the grade before the termination, and a runner row with `outcome: "pass"` and `timed_out: true` stayed a pass. No committed study changes. Contributed by @Barack-zero-to-one.
