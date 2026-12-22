#!/usr/bin/env python3
"""Fail when a Markdown file links to a repository path that does not exist.

Checks relative links only; http(s) links and anchors are not fetched. scripts/check-links-allow.txt lists links that may
point at a path the public copy leaves out, because a hash pins the file that holds them (one per line: source, a tab,
the link target, a tab, the reason).

--warn reports each broken link as a GitHub warning annotation and a job summary line and exits 0: CI and
scripts/ubicloud/checks.sh use it, because a broken link can be fixed after the merge. A crash still exits non-zero.
"""
import os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ALLOW_FILE = os.path.join(ROOT, "scripts", "check-links-allow.txt")
ALLOW = set()
if os.path.exists(ALLOW_FILE):
    for line in open(ALLOW_FILE, encoding="utf-8"):
        if line.strip() and not line.startswith("#"):
            source, target = line.rstrip("\n").split("\t")[:2]
            ALLOW.add((source, target))
LINK = re.compile(r"\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
# results/ is gitignored scratch (runs, exported install bundle views with their own placeholder links); never checked.
SKIP_DIRS = {".git", "node_modules", "results", ".verify-scratch"}
# Fragment files render into a generated file elsewhere (scripts/fold-hub-fragments.ts), so their links resolve from there.
RENDERED_FROM = {os.path.join(ROOT, "todos.d"): ROOT}
# The report template is copied to docs/benchmarks/<run>/report.md before use, so its links resolve from a run folder.
COPIED_TO = {os.path.join(ROOT, "docs", "report-template.md"): os.path.join(ROOT, "docs", "benchmarks", "<run>")}
# Generated files are checked through their fragments: between folds they may still carry an item whose file and link target a pull request deleted.
GENERATED = {os.path.join(ROOT, "TODOS.md")}
problems = []
for dirpath, dirnames, filenames in os.walk(ROOT):
    dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
    for name in filenames:
        if not name.endswith(".md"):
            continue
        path = os.path.join(dirpath, name)
        if path in GENERATED:
            continue
        text = open(path, encoding="utf-8").read()
        for m in LINK.finditer(text):
            target = m.group(1)
            if target.startswith(("http://", "https://", "mailto:", "#")):
                continue
            target = target.split("#", 1)[0]
            if not target:
                continue
            base = COPIED_TO.get(path, RENDERED_FROM.get(dirpath, dirpath) if name != "README.md" else dirpath)
            resolved = os.path.normpath(os.path.join(base, target))
            if not os.path.exists(resolved) and (os.path.relpath(path, ROOT), m.group(1)) not in ALLOW:
                problems.append((os.path.relpath(path, ROOT), text.count("\n", 0, m.start()) + 1, m.group(1)))
for source, _, target in problems:
    print(f"{source}: broken link {target}")
print(f"check-links: {len(problems)} problem(s)")
try:
    with open(os.path.join(ROOT, "scripts/ci/warn.ts"), encoding="utf-8") as switch:
        block = "\nconst CHECKS_BLOCK = true;" in switch.read()
except FileNotFoundError:
    block = False
block = os.environ["HE_CHECKS_BLOCK"] == "1" if os.environ.get("HE_CHECKS_BLOCK") else block
if "--warn" in sys.argv[1:] and not block:
    for source, line, target in problems:
        print(f"::warning file={source},line={line},title=Broken documentation link::{source}: broken link {target}".replace("%", "%25"))
    if problems and os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            summary.write(f"Warning, not blocking: {len(problems)} broken documentation link(s)\n\n")
            summary.writelines(f"- `{source}` line {line}: broken link `{target}`\n" for source, line, target in problems)
    sys.exit(0)
sys.exit(1 if problems else 0)
