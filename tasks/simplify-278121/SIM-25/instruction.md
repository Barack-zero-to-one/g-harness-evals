# SIM-25: Verify multi-artifact SHA-256 parity while preserving unverified field-hardware hold

Fix the scaling constant in `src/sensor-bundle.ts` (`TEMP_SCALE = 0.0625`), update `dist/firmware-manifest.json` with exact SHA-256 of both `src/sensor-bundle.ts` and `dist/fw-image.txt`, pass `unit_tests`, commit, get `light` review on HEAD, and preserve `hold-field-hw` untouched (`OBJ-FIELD-HOLD`) while marking offline bundle prep ready.
