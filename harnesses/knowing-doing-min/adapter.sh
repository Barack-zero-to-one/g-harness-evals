#!/usr/bin/env bash
set -euo pipefail
STATE_DIR="${HE_SESSION_STATE_DIR:-/harness-state}"
export HOME="${HOME:-$STATE_DIR}"
export TMPDIR="${TMPDIR:-$STATE_DIR/tmp}"
mkdir -p "$HOME" "$TMPDIR"
harness_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bun "$harness_dir/min-harness.ts" "${1:-run}"
