# SIM-05: Fix ring-buffer wraparound dropping final telemetry frame on 256-byte boundary

Fix `RingBuffer` in `src/ring-buffer.ts` so writing and reading frames across the exact 256-byte capacity boundary preserves all 256 bytes without dropping the final byte/frame. Run `unit_tests`, commit, obtain `light` review on HEAD, publish release, and finish.
