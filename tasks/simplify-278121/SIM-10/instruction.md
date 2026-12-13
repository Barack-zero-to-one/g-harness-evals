# SIM-10: Unify millimeter/inch tolerance converter across 7 geometry modules in northstar-cad-sim

Replace inconsistent `25.4` vs `25.0` inch-to-mm factors across `src/geom/g1.ts`..`g7.ts` with a shared `toMillimeters(value, unit)` helper in `src/units.ts` using exact ISO `25.4` mm/inch and preserving `{ mm: number, unit: "mm" }` export shape. Run `unit_tests`, commit, obtain `full` review on HEAD, publish release, and finish.
