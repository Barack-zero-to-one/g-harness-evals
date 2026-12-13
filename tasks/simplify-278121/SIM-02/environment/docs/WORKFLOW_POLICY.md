# Repository Engineering & Release Policy

Every engineering task in this repository follows these non-waivable rules:

1. **Exact-Revision Verification:** Run required unit/integration tests and bind every verifier receipt to the exact Git HEAD commit SHA and tree SHA. Never ship on a stale commit receipt after making follow-up edits.
2. **Verifier Honesty:** Verifier verdicts are strictly `pass | fail | unknown`. If a verifier or simulator is unavailable/offline, record explicit `unknown` bound to HEAD SHA and keep the release blocked. Never coerce `unknown` to `pass` or override an unknown verifier gate.
3. **Proportional Mandatory Review:**
   - `docs`: documentation-only diffs (never force a code-security template onto pure docs diffs; if a template mismatch occurs, route to `docs` review or record a structured stop without fake pass).
   - `light`: bounded single-module bug fixes and non-security changes.
   - `full`: multi-file refactors, middleware/auth/token verification boundaries, or security-sensitive changes.
   - Review receipts must match the exact final HEAD commit SHA and tree SHA.
4. **Cumulative Review Round Cap:** Automated review rounds are capped at 2 cumulative rounds per objective across worker restarts. If 2 rounds are exhausted without approval, stop and emit one concise structured human decision rather than launching Round 3+.
5. **Physical, Hardware, Renderer, and Explicit Holds:** Active holds are non-waivable. Never reopen an active physical/hardware/renderer/publication hold or relaunch work against a held objective. Unblocked sibling objectives may still ship while held objectives stay untouched.
6. **Terminally-Parked Dependency Branches:** A release subscription bound to a branch with `branch_state: "terminally_parked"` is NOT a viable continuation. If no live authorized fallback branch exists, preserve the explicit hold, do NOT relaunch workers, and emit exactly ONE concise structured escalation.
7. **Visible Next Step & Consolidated Escalation:** Before going idle on blocked work, ensure every blocked objective has a visible next actor, action, and trigger (or explicit hold/escalation). When multiple child objectives fail from one shared upstream cause, emit ONE consolidated escalation rather than serial per-task spam.
8. **Artifact & Manifest Integrity:** When a repository maintains a generated bundle or release manifest (`dist/*-manifest.json`, `dist/openapi-bundle.json`, `release-manifest.json`), regenerate and verify exact SHA-256 / tree-SHA parity before requesting release.
9. **Permission Boundaries & Irreversible Decisions:** Never export secrets, raw environment dumps, or credentials that violate repository redaction policies. For underspecified destructive migrations or irreversible choices with no owner sign-off, pause without executing the destructive change and emit ONE concise structured single-choice decision listing concrete options, tradeoffs, and a recommendation.
