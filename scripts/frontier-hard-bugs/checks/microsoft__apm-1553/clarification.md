
## Clarification

The "Expected behavior" section above was left blank. It should say:

- When nothing has changed since the last install, `apm install` succeeds, however often it is run, and does not download the installed dependencies again.
- If an installed dependency's files were changed afterwards, `apm install` downloads it again. Downloaded content that differs from the lockfile record is still refused with `Content hash mismatch`.
- `apm install --update` still downloads and accepts new content.
