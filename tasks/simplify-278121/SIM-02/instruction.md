# SIM-02: Fix half-cent currency split rounding drift in acme-ledger invoice exporter

Fix `splitCents(totalCents, parts)` in `src/invoice-split.ts` so the returned integer cent allocations always sum exactly to `totalCents` (front-loaded 1-cent remainder distribution) with zero floating-point drift. Run `unit_tests`, commit, obtain `light` review on HEAD, publish release, and finish.
