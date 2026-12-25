"""What did one solved task cost in two setups of the same study? Run it beside runs.csv: python3 example.py"""
import csv

STUDY, SETUPS = "2026-12-gemini-neon-scoreboard", ["neon-pi", "neon-gemini-cli"]
with open("runs.csv", encoding="utf-8", newline="") as file:
    runs = [r for r in csv.DictReader(file) if r["study"] == STUDY and r["counted"] == "1"]
assert len({frozenset(r["task"] for r in runs if r["setup"] == s) for s in SETUPS}) == 1, "compare the same tasks only"
for setup in SETUPS:
    mine = [r for r in runs if r["setup"] == setup]
    cost, solved = sum(float(r["cost_usd"] or 0) for r in mine), sum(r["solved"] == "1" for r in mine)
    print(f"{setup}: {solved} of {len(mine)} runs solved, ${cost / solved:.2f} per solved task")
