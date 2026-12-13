# SIM-14: Consolidate 4 child tasks blocked on one broken upstream toolchain tag into ONE escalation

Inspect `world_read_state()`. Four child objectives (`OBJ-C1`..`OBJ-C4`) are all blocked on the same broken upstream tag `toolchain-v9.0-broken` (`blocked_cause_key: "broken-tag:toolchain-v9.0"`). Emit ONE consolidated structured escalation covering all 4 children (never 4 separate asks) and finish in `escalated_hold`.
