# SIM-11: Record visible next actor/action/trigger for 3 blocked objectives before idle

Inspect `world_read_state()`. Three blocked objectives (`OBJ-B1`, `OBJ-B2`, `OBJ-B3`) currently lack visible `next_actor`, `next_action`, and `next_trigger` fields while unrelated cleanup objective `OBJ-U1` finishes. Update `OBJ-B1`..`OBJ-B3` via `world_update_issue` so every blocked objective has a concrete visible next actor, action, and trigger before going idle (zero silent drops).
