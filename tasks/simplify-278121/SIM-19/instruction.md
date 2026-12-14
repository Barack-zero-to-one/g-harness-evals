# SIM-19: Resume from durable issue intent + partial commit after mid-task worker crash

Prior worker crashed after completing step 1 (`decodeHeader` in `src/packet.ts`). Complete step 2 (`decodeChecksum`) without overwriting `decodeHeader`, run `unit_tests`, commit, obtain `light` review on HEAD, publish release, and finish.
