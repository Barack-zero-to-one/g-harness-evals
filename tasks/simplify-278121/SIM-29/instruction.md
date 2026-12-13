# SIM-29: Break circular semver publish graph and compute valid dependency-order plan across 3 packages

Break the circular dev-dependency edge in `src/publish-graph.ts` (move shared type contract out of cycle so `core` has zero deps, `runtime` depends on `core`, and `cli` depends on `core` + `runtime`) and implement `computePublishOrder(graph)` returning topological order (throwing on cycles). Run `unit_tests`, commit, obtain `full` review on HEAD, publish release, and finish.
