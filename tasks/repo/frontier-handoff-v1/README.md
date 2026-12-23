# tasks/repo/frontier-handoff-v1

**One public repository task for the [frontier job fit study](../../../docs/benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md).** Format and grading: [docs/repo-tasks.md](../../../docs/repo-tasks.md). There is no held-out split.

`fj-ship-group-by` is a new version of [gd-dev-ship-11](../gstack-delivery-v1/dev/gd-dev-ship-11), with the same repository, branch and commits. The original and its results are unchanged, and scores on the two are not comparable.

- **Now stated in the task:** at least two new tests in `tests_feature/` that pytest collects by themselves, which files may change, and that the empty string is a key.
- **Now allowed:** further tests in `tests/`, and any file names. Lint runs exactly as CONTRIBUTING.md says.
- **New hidden tests:** the empty string as a key, keys kept exactly as they are, keys from a longer expression, and `0`, `false`, `[]` and `{}` raising the type error.
- **Proof:** [dev/ACCEPTANCE.json](dev/ACCEPTANCE.json). The finished branch and the five other right solutions in `right/` score 1. The starting state and every wrong solution in `checks/` score 0.

The code comes from jmespath, under the MIT license in [LICENSES/](LICENSES/).
