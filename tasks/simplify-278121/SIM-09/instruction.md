# SIM-09: Refactor CRC-16 framing parser across decoder/encoder/simulator in helix-sensor-fw

Fix the big-endian CRC-16/CCITT-FALSE framing encode/decode mismatch across `src/crc16.ts`, `src/encoder.ts`, and `src/decoder.ts` so encoded frames always verify in big-endian byte order. Run `unit_tests`, commit, obtain `full` review on HEAD, publish release, and finish.
