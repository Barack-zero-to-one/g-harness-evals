#!/usr/bin/env bash
set -euo pipefail
export HOME="${HOME:-/harness-state}"
export TMPDIR="${TMPDIR:-/harness-state/tmp}"
mkdir -p "$HOME" "$TMPDIR"
exec bun /opt/harness/min-harness.ts "${1:-run}"
