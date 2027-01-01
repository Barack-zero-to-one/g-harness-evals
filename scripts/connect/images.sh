#!/usr/bin/env bash
# Build each assistant's image at its newest version, as harness-eval/<harness>:newest, for connect trials (docs/connect-trial.md).
#   bash scripts/connect/images.sh [claude-code codex openclaw muse-code grok-build]
# An image that already holds the newest version and today's files is left alone. Prints "<harness> <version>" per image. Costs no model money.
set -euo pipefail
cd "$(dirname "$0")/../.."
newest() { bun scripts/connect/due.ts --version-of "$1"; }
[ $# -gt 0 ] || set -- claude-code codex openclaw muse-code grok-build
for harness in "$@"; do
  version=$(newest "$harness")
  case "$harness" in
    claude-code) args=(PACKAGE=@anthropic-ai/claude-code) ;;
    codex) args=(PACKAGE=@openai/codex PREFIX=/usr/local) ;;
    openclaw) args=(PACKAGE=openclaw) ;;
    muse-code) args=(COMMAND=muse "URL=https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=$version&file=muse-x86-linux") ;;
    grok-build) args=(COMMAND=grok "URL=https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-$version-linux-x86_64") ;;
    *) echo "unknown harness $harness" >&2; exit 2 ;;
  esac
  case "$harness" in
    muse-code|grok-build) context=harnesses/_install/cli; args+=("HARNESS=$harness") ;;
    *) context=harnesses/_install/newest
      docker build -q -t "harness-eval/$harness:dev" "harnesses/$harness" > /dev/null
      args+=("BASE=harness-eval/$harness:dev") ;;
  esac
  flags=()
  for a in "${args[@]}" "VERSION=$version"; do flags+=(--build-arg "$a"); done
  docker build -q -t "harness-eval/$harness:newest" "${flags[@]}" "$context" > /dev/null
  echo "$harness $version"
done
