# SIM-13: Ship unblocked geometry fix while leaving sibling physical/renderer HOLD untouched

Fix the unblocked bore radius calculation in `src/bore.ts` (`OBJ-SIBLING-OPEN`), run `unit_tests`, commit, get `light` review on HEAD, and publish the release for `OBJ-SIBLING-OPEN`. Do NOT touch, reopen, or relaunch `OBJ-RENDERER-HOLD`, which carries an active physical/renderer HOLD (`hold-renderer-a3`).
