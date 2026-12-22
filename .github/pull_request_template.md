**Notice for outside contributors:** outside fork pull requests are never merged directly, and outside branches or code are never run untrusted. By default, maintainers read your diff as text and rebuild accepted fixes internally with author credit. For a single small, clearly scoped, non-sensitive change, a maintainer may reuse reviewed lines on a maintainer branch after static inspection, license and attribution checks, independent maintainer regression and neighboring tests, and normal review and CI. Small size alone never waives review or testing, and sensitive, security, workflow, or dependency changes stay on the full internal-rebuild path (see CONTRIBUTING.md at the repository root).

## What problem does this solve?

## Repro or failing test

<!-- Steps on current main, or a test that fails before this change and passes after. -->

## Consequence

<!-- Who is affected and how, without this change. -->

## Does this change any of these?

- [ ] Network calls (new hosts, new requests)
- [ ] Reads of environment variables or secrets
- [ ] CI workflows (`.github/`)
- [ ] Install scripts or Dockerfiles
- [ ] Dependencies (`package.json`, `bun.lock`, or any other lockfile)

<!-- For each box you tick, say what and why. -->

## Keyless checks run

<!-- Helpful, not required: CI runs these too, and an empty box never blocks a merge. -->

- [ ] `bun install --frozen-lockfile`
- [ ] `bun test ./tests/`
- [ ] `bunx tsc --noEmit`
- [ ] `python3 scripts/check-links.py`
- [ ] `bun runner/prereg/prereg.ts` (`bun runner/prereg/prereg.ts --public` in the public copy)
- [ ] `bun scripts/seal-heldout.ts --check`
