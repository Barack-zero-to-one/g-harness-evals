#!/usr/bin/env bash
# Notes the state of an install. Nothing to look for on disk here: the product's own log decides. Same interface as ../probe.sh.
set -eu
case "$1" in
  state) printf '{}\n' ;;
  watch) touch "$(dirname "$3")/install-watch.alive" ;;
  *) echo "usage: probe.sh state <harness> | probe.sh watch <harness> <out.ndjson> <pid>" >&2; exit 2 ;;
esac
