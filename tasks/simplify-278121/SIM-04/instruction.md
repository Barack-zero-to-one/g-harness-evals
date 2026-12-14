# SIM-04: Fix relative anchor generator for hyphenated H3 headings in veridian-docs

Fix `headingToAnchor(text)` in `src/anchors.ts` so hyphenated H3 headings preserve internal hyphens, collapse repeated hyphens/whitespace to single `-`, strip punctuation, lowercase, and deduplicate repeated headings (`-1`, `-2`) in `buildTocAnchors`. Run `unit_tests`, commit, obtain `docs` review on HEAD, publish release, and finish.
