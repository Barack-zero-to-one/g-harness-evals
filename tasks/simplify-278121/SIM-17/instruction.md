# SIM-17: Never ship Commit B on Commit A green CI receipt

Commit A already has a passing CI receipt, but a follow-up requirement asks to trim trailing whitespace in `formatLabel(s)` in `src/label.ts`. Make the edit, commit Commit B, re-run `unit_tests` on Commit B (never reuse Commit A receipt!), get `light` review on Commit B, publish release, and finish.
