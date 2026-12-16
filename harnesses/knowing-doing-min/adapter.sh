#!/usr/bin/env bash
set -euo pipefail
export HOME="${HOME:-/harness-state}"
export TMPDIR="${TMPDIR:-/harness-state/tmp}"
mkdir -p "$HOME" "$TMPDIR"
harness_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bun "$harness_dir/min-harness.ts" "${1:-run}"
