#!/usr/bin/env bash
# Build the gbrain sidecar image (gbrain/Dockerfile) for one gbrain commit, keyless by default (docs/gbrain-arm.md,
# "Checking a gbrain commit"):
#
#   scripts/build-gbrain-image.sh [--gbrain <full sha or branch>] [--tag <image tag>] [--out <dir>]
#                                 [--target keyword|keyword-keyless|embedded] [--embedded] [--dry-run] [--no-cache]
#                                 [--sealed-root <dir>] [--world <tasks/multiuser/<set>/world/world.json>]
#
# Default: the keyword target (gbrain at the pin in gbrain/pin.json, all keyword brains, the install bundle) tagged
# harness-eval/gbrain:dev, no key anywhere. --target keyword-keyless builds only the four brains and /install that
# keyless scripts/gbrain-check.ts reads (dev, heldout, dev-company, dev-member; omitting heldout-company, heldout-member,
# dev-member-acl, dev-labelled and dev-company-labelled), defaults its tag to harness-eval/gbrain:dev-keyless (refusing
# harness-eval/gbrain:dev so it never overwrites the full keyword image), and refuses --embedded, --sealed-root and --world. --target embedded
# is equivalent to --embedded. --embedded also builds the embedded target: it starts the metering proxy on every
# interface with a scratch ledger beside the output and a $1 lease, runs the Dockerfile's builder stage as a container with
# gbrain/.build/brains/<split>-embedded bind-mounted at /brain (the path the sidecar serves from, so the PGLite store's
# recorded path relocates nowhere) and OPENAI_BASE_URL=http://host.docker.internal:<port>/gbrain-image/openai (the route only;
# the proxy holds the key on the host and meters every /v1/embeddings call), builds each bot-visible brain with
# build-brain.ts --embeddings, writes the proxy's usage summary into each brain's manifest.json, stops the proxy and builds the
# embedded target under <tag>. The docker build output goes to <out>/build.log; on failure the failing stage, the last 20 lines
# and the log path are printed under HE-GBRAIN-007 and the exit code is 2. --dry-run prints what would run and the
# prerequisites (docker, bun, the key in the shell for --embedded) without building. Only this shell's proxy process reads
# OPENAI_API_KEY; the container never sees it.
#
# --sealed-root <dir> (docs/sealed-custody.md) builds the keyword target from a custodian's sealed root, the
# directory scripts/sealed/open.ts writes outside any checkout: <dir>/world/world.json replaces the public world and
# <dir>/corpus/heldout/ replaces the public heldout corpus pages. The script refuses a root inside this checkout and refuses
# --embedded (the embedded brains are built inside the checkout's gbrain/.build, not supported for sealed sets yet). It
# computes the world's sha256 and the corpus digest and compares them with the root's opening-receipt.json (world_sha256,
# heldout_corpus_sha256); a mismatch is exit 2 under HE-SEALED-005. The build then gets the two directories as BuildKit named
# contexts, both digests as build arguments (the Dockerfile checks them again) and the label harness-eval.sealed=true.
# A root whose receipt has own_world (a set with its own world, scripts/sealed/seal.ts --world) builds its dev brains from
# the public world (OWN_WORLD=1), and when <dir>/world/people.json names an owner (checked against the receipt), the
# heldout bot-visible brain names that member as gbrain's owner (HELDOUT_OWNER_MEMBER), the sealed form of --world's owner.
# A sealed image is tagged harness-eval/gbrain:sealed-<run_id of the receipt>: the public default tag is replaced by it and
# any other tag is refused, so a plaintext run on this machine never picks up the sealed brains.
# The docker build output then goes to <dir>/logs/build-gbrain-image.log, and a failure prints the stage and that path,
# never the log's last lines (docs/sealed-custody.md, "What may print").
#
# --world <file> (internal-task v0.4, docs/tasks.md "A set with its own world") builds the keyword target from a task set's own
# world, tasks/multiuser/<set>/world/world.json, and its dev brain pages, <set>/corpus/dev/, which replace the public dev
# corpus pages. The world file must sit at that place in this checkout. The build gets the world's directory and the
# corpus directory as the named contexts world-input and dev-corpus, and their digests as WORLD_SHA256 and DEV_CORPUS_SHA256
# (the Dockerfile checks both and records dev_corpus_sha256 in image.json). The image is tagged
# harness-eval/gbrain:world-<first 12 of the world sha256>, the tag the runner defaults to for that set's dev gbrain cells
# and checks against those digests (HE-GBRAIN-002). It refuses --sealed-root and --embedded. When the set's world directory
# holds people.json with an owner (the owner-identity set), the dev bot-visible brain names that member as gbrain's owner
# (OWNER_MEMBER, gbrain/build-brain.ts --owner) and the sidecar binds each trial token to it.
# --dry-run prints the paths and digests, never file contents. The image is never pushed: an image built with --sealed-root
# holds the plaintext heldout corpus and stays on the machine that built it.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$(pwd)
gbrain=$(jq -r '.gbrain.commit' gbrain/pin.json)
tag=harness-eval/gbrain:dev
tag_set=0
out=
embedded=0
target=keyword
target_set=0
dry=0
nocache=
sealed_root=
sealed_args=()
sealed_owner_args=()
world_file=
world_args=()
model=$(jq -r '.embeddings.model' gbrain/pin.json)
# The installer rung: the hermes installer's SOUL.md seed is Hermes's own file at the pinned Hermes commit, checked by sha256 in the build.
hermes_args=(--build-arg "HERMES_COMMIT=$(jq -r '.commit' harnesses/hermes/pin.json)" --build-arg "HERMES_SOUL_SHA256=$(jq -r '.soul_md.sha256' harnesses/hermes/pin.json)")
while [ $# -gt 0 ]; do
  case "$1" in
    --gbrain) gbrain="$2"; shift 2 ;;
    --tag) tag="$2"; tag_set=1; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --target) [ $# -ge 2 ] || { echo "build-gbrain-image: --target requires a value (keyword, keyword-keyless or embedded)" >&2; exit 2; }; target="$2"; target_set=1; shift 2 ;;
    --embedded) embedded=1; shift ;;
    --dry-run) dry=1; shift ;;
    --no-cache) nocache=--no-cache; shift ;;
    --sealed-root) sealed_root="$2"; shift 2 ;;
    --world) world_file="$2"; shift 2 ;;
    -h|--help) sed -n '2,/^set -euo pipefail/{/^set /!p}' "$0"; exit 0 ;;
    *) echo "unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
done
case "$target" in
  keyword|keyword-keyless|embedded) ;;
  *) echo "build-gbrain-image: --target must be keyword, keyword-keyless or embedded (got '$target')" >&2; exit 2 ;;
esac
if [ "$target" = embedded ]; then
  embedded=1
elif [ "$embedded" = 1 ]; then
  if [ "$target" = keyword-keyless ]; then
    echo "build-gbrain-image: --target keyword-keyless does not work with --embedded (embedded builds from the keyword target)" >&2
    exit 2
  elif [ "$target_set" = 1 ]; then
    echo "build-gbrain-image: --target keyword conflicts with --embedded; pass --target embedded or --embedded alone" >&2
    exit 2
  fi
  target=embedded
fi
build_target="$target"
[ "$build_target" != embedded ] || build_target=keyword
if [ "$build_target" = keyword-keyless ]; then
  if [ "$tag_set" = 0 ]; then
    tag=harness-eval/gbrain:dev-keyless
  elif [ "$tag" = harness-eval/gbrain:dev ]; then
    echo "build-gbrain-image: --target keyword-keyless cannot use tag harness-eval/gbrain:dev (reserved for the full keyword image); omit --tag for harness-eval/gbrain:dev-keyless or pass another --tag" >&2
    exit 2
  fi
fi
[ -z "$world_file" ] || [ -z "$sealed_root" ] || { echo "build-gbrain-image: --world does not work with --sealed-root: a set's own world is a public dev world" >&2; exit 2; }
if [ -n "$sealed_root" ]; then
  [ "$embedded" = 0 ] || { echo "build-gbrain-image: --sealed-root does not work with --embedded: the embedded brains are built inside the checkout's gbrain/.build and are not supported for sealed sets yet (docs/sealed-custody.md)" >&2; exit 2; }
  [ "$build_target" = keyword ] || { echo "build-gbrain-image: --sealed-root does not work with --target $target: a sealed build must include the held-out brains (use --target keyword)" >&2; exit 2; }
  [ -d "$sealed_root" ] || { echo "build-gbrain-image: --sealed-root $sealed_root is not a directory" >&2; exit 2; }
  sealed_root=$(cd "$sealed_root" && pwd -P)
  case "$sealed_root/" in "$(pwd -P)/"*) echo "build-gbrain-image: the sealed root $sealed_root is inside the checkout $(pwd -P); sealed plaintext stays outside any git checkout (docs/sealed-custody.md)" >&2; exit 2 ;; esac
  for need in world/world.json opening-receipt.json; do [ -f "$sealed_root/$need" ] || { echo "build-gbrain-image: the sealed root $sealed_root has no $need" >&2; exit 2; }; done
  [ -d "$sealed_root/corpus" ] || { echo "build-gbrain-image: the sealed root $sealed_root has no corpus/ directory" >&2; exit 2; }
  sealed_world=$(sha256sum "$sealed_root/world/world.json" | cut -d' ' -f1)
  sealed_corpus=$(cd "$sealed_root/corpus" && find . -type f -printf '%P\n' | LC_ALL=C sort | xargs -r -d '\n' sha256sum | sha256sum | cut -d' ' -f1)
  receipt_world=$(jq -r '.world_sha256 // empty' "$sealed_root/opening-receipt.json")
  receipt_corpus=$(jq -r '.heldout_corpus_sha256 // empty' "$sealed_root/opening-receipt.json")
  [ "$sealed_world" = "$receipt_world" ] || { echo "HE-SEALED-005 $sealed_root/world/world.json has sha256 $sealed_world, the opening receipt records world_sha256 ${receipt_world:-none}" >&2; exit 2; }
  [ "$sealed_corpus" = "$receipt_corpus" ] || { echo "HE-SEALED-005 $sealed_root/corpus has digest $sealed_corpus, the opening receipt records heldout_corpus_sha256 ${receipt_corpus:-none}" >&2; exit 2; }
  # A sealed image never takes the public tag: a plaintext run on this machine would otherwise read the sealed brains.
  sealed_run_id=$(jq -r '.run_id // empty' "$sealed_root/opening-receipt.json")
  [[ "$sealed_run_id" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] || { echo "build-gbrain-image: the opening receipt in $sealed_root names no usable run_id" >&2; exit 2; }
  [ "$tag" != harness-eval/gbrain:dev ] || tag="harness-eval/gbrain:sealed-$sealed_run_id"
  [ "$tag" = "harness-eval/gbrain:sealed-$sealed_run_id" ] || { echo "build-gbrain-image: a --sealed-root build is tagged harness-eval/gbrain:sealed-$sealed_run_id, never $tag" >&2; exit 2; }
  sealed_args=(--build-context "world-input=$sealed_root/world" --build-context "heldout-corpus=$sealed_root/corpus"
    --build-arg "SEALED_WORLD_SHA256=$sealed_world" --build-arg "SEALED_CORPUS_SHA256=$sealed_corpus" --label harness-eval.sealed=true)
  # A set with its own world (the receipt's own_world; scripts/sealed/seal.ts --world, the owner-identity banks): its world
  # has held-out records only, so the dev brains are built from the public world (OWN_WORLD), and when its world/people.json
  # names an owner, the heldout bot-visible brain names that member as gbrain's owner (HELDOUT_OWNER_MEMBER), as --world
  # does for a dev set. The member id is sealed text, so it is passed apart from sealed_args and never printed.
  if jq -e '.own_world | type == "object"' "$sealed_root/opening-receipt.json" >/dev/null; then
    sealed_args+=(--build-arg OWN_WORLD=1)
    people_file="$sealed_root/world/people.json"
    if [ -f "$people_file" ]; then
      people_want=$(jq -r '.own_world["world/people.json"] // empty' "$sealed_root/opening-receipt.json")
      people_sha=$(sha256sum "$people_file" | cut -d' ' -f1)
      [ "$people_sha" = "$people_want" ] || { echo "HE-SEALED-005 $people_file has sha256 $people_sha, the opening receipt records own_world world/people.json ${people_want:-none}" >&2; exit 2; }
      heldout_owner=$(jq -r '.owner // empty' "$people_file")
      [[ "$heldout_owner" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "build-gbrain-image: $people_file names no owner member id (the value is sealed text, so it is not printed)" >&2; exit 2; }
      sealed_owner_args=(--build-arg "HELDOUT_OWNER_MEMBER=$heldout_owner")
    fi
  fi
fi
if [ -n "$world_file" ]; then
  [ "$embedded" = 0 ] || { echo "build-gbrain-image: --world does not work with --embedded yet: the embedded brains are built from the public world" >&2; exit 2; }
  [ "$build_target" = keyword ] || { echo "build-gbrain-image: --world does not work with --target $target: a set world build must include every dev brain (use --target keyword)" >&2; exit 2; }
  [ -f "$world_file" ] || { echo "build-gbrain-image: --world $world_file is not a file" >&2; exit 2; }
  world_rel=$(realpath --relative-to="$root" "$world_file")
  [[ "$world_rel" =~ ^tasks/multiuser/[a-z0-9][a-z0-9.-]*(/[a-z0-9][a-z0-9.-]*)?/world/world\.json$ ]] || { echo "build-gbrain-image: --world names $world_rel; a set's world is tasks/multiuser/<task_set>/world/world.json in this checkout" >&2; exit 2; }
  world_corpus="$root/$(dirname "$(dirname "$world_rel")")/corpus"
  [ -d "$world_corpus/dev" ] || { echo "build-gbrain-image: $world_rel has no dev brain pages beside it ($world_corpus/dev/)" >&2; exit 2; }
  world_sha=$(sha256sum "$root/$world_rel" | cut -d' ' -f1)
  world_corpus_sha=$(cd "$world_corpus" && find . -type f -printf '%P\n' | LC_ALL=C sort | xargs -r -d '\n' sha256sum | sha256sum | cut -d' ' -f1)
  [ "$tag" != harness-eval/gbrain:dev ] || tag="harness-eval/gbrain:world-${world_sha:0:12}"
  world_args=(--build-context "world-input=$root/$(dirname "$world_rel")" --build-context "dev-corpus=$world_corpus"
    --build-arg "WORLD_SHA256=$world_sha" --build-arg "DEV_CORPUS_SHA256=$world_corpus_sha")
  # owner-identity: a set whose world/people.json names an owner gets a dev bot-visible brain with that owner (build-brain.ts --owner).
  people_file="$root/$(dirname "$world_rel")/people.json"
  if [ -f "$people_file" ]; then
    owner_member=$(jq -r '.owner // empty' "$people_file")
    [[ "$owner_member" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "build-gbrain-image: $people_file names no owner member id (got '$owner_member')" >&2; exit 2; }
    world_args+=(--build-arg "OWNER_MEMBER=$owner_member")
  fi
fi
[ -n "$out" ] || out="$root/gbrain/.build"
mkdir -p "$out"
# The Dockerfile's embedded target copies the brains from gbrain/.build/brains inside the build context, whatever --out is;
# --out gets a copy of each brain beside its logs once the image is built.
brains="$root/gbrain/.build/brains"
log="$out/build.log"
# A sealed build's docker output can name sealed corpus pages, so its log stays in the sealed root and is never printed.
if [ -n "$sealed_root" ]; then mkdir -p "$sealed_root/logs"; log="$sealed_root/logs/build-gbrain-image.log"; fi
proxy_pid=
cleanup() { if [ -n "$proxy_pid" ] && kill -0 "$proxy_pid" 2>/dev/null; then kill -TERM "$proxy_pid" 2>/dev/null || true; wait "$proxy_pid" 2>/dev/null || true; fi; }
trap cleanup EXIT

fail() {
  # $1: what failed. The failing stage is the last "FROM ... AS <stage>" docker printed before the error.
  local stage
  stage=$(grep -oE '^#[0-9]+ \[[a-z-]+ +[0-9]+/[0-9]+\]' "$log" 2>/dev/null | tail -1 | sed -E 's/^#[0-9]+ \[([a-z-]+) .*/\1/' || true)
  if [ -n "$sealed_root" ]; then
    echo "HE-GBRAIN-007 $1 (gbrain $gbrain, tag $tag)${stage:+; failing stage: $stage}; the build log is $log (custody only: a sealed build's log is never printed)" >&2
    exit 2
  fi
  echo "HE-GBRAIN-007 $1 (gbrain $gbrain, tag $tag)${stage:+; failing stage: $stage}; last lines of $log:" >&2
  tail -20 "$log" >&2 || true
  exit 2
}

plan() {
  echo "gbrain commit/ref: $gbrain"
  echo "tag:               $tag"
  echo "target:            $target"
  echo "output:            $out (build.log${embedded:+, ledger.sqlite, proxy-usage.ndjson, brains/<split>-embedded})"
  [ -z "$sealed_root" ] || echo "sealed root:       $sealed_root (world_sha256 $sealed_world, heldout_corpus_sha256 $sealed_corpus, both match opening-receipt.json)"
  [ -z "$world_file" ] || echo "set world:         $world_rel (world_sha256 $world_sha, dev_corpus_sha256 $world_corpus_sha)"
  [ -z "${owner_member:-}" ] || echo "brain owner:       $owner_member (from $(dirname "$world_rel")/people.json)"
  [ -z "${heldout_owner:-}" ] || echo "heldout owner:     the member $sealed_root/world/people.json names (sha256 ${people_sha:0:12}; sealed text, not printed)"
  echo "keyword build:     docker build $nocache --build-arg GBRAIN_COMMIT=$gbrain ${hermes_args[*]}${sealed_root:+ ${sealed_args[*]}}${world_file:+ ${world_args[*]}} --target $build_target -t $tag -f gbrain/Dockerfile ."
  if [ "$embedded" = 1 ]; then
    echo "embedded build:    docker build --build-arg GBRAIN_COMMIT=$gbrain --target builder -t $tag-builder -f gbrain/Dockerfile ."
    echo "                   metering proxy on <docker bridge gateway>:<port> with the gbrain-image slot bound, ledger $out/ledger.sqlite, lease \$1, run id gbrain-image-embed-<ts>, allow-models $model"
    echo "                   docker run --rm --add-host host.docker.internal:host-gateway -e OPENAI_BASE_URL=http://host.docker.internal:<port>/gbrain-image/openai -v gbrain/.build/brains/<split>-embedded:/brain $tag-builder build-brain.ts --split <split> --embeddings $model --out /brain"
    echo "                   docker build --build-arg GBRAIN_COMMIT=$gbrain --target embedded -t $tag -f gbrain/Dockerfile ."
  fi
  echo "prerequisites:"
  command -v docker >/dev/null && echo "  docker: $(docker --version)" || echo "  docker: MISSING"
  command -v bun >/dev/null && echo "  bun: $(bun --version)" || echo "  bun: MISSING"
  if [ "$embedded" = 1 ]; then
    [ -n "${OPENAI_API_KEY:-}" ] && echo "  OPENAI_API_KEY: set in this shell (read by the proxy only)" || echo "  OPENAI_API_KEY: MISSING in this shell (the proxy needs it; the container never sees it)"
  fi
}

if [ "$dry" = 1 ]; then plan; exit 0; fi
command -v docker >/dev/null || { echo "HE-GBRAIN-007 docker is not installed" >&2; exit 2; }
command -v bun >/dev/null || { echo "HE-GBRAIN-007 bun is not installed" >&2; exit 2; }
: > "$log"

echo "[build-gbrain-image] $build_target target: gbrain $gbrain -> $tag (log $log)${sealed_root:+, sealed root $sealed_root}"
docker build $nocache --build-arg "GBRAIN_COMMIT=$gbrain" "${hermes_args[@]}" ${sealed_args[@]+"${sealed_args[@]}"} ${sealed_owner_args[@]+"${sealed_owner_args[@]}"} ${world_args[@]+"${world_args[@]}"} --target "$build_target" -t "$tag" -f gbrain/Dockerfile . >> "$log" 2>&1 || fail "docker build of the $build_target target failed"
docker run --rm --entrypoint cat "$tag" /opt/sidecar/image.json > "$out/image.json"
if [ -n "$world_file" ]; then
  got_world=$(jq -r '.world_sha256 // empty' "$out/image.json"); got_corpus=$(jq -r '.dev_corpus_sha256 // empty' "$out/image.json")
  [ "$got_world" = "$world_sha" ] && [ "$got_corpus" = "$world_corpus_sha" ] || fail "image $tag records world ${got_world:-none} and dev corpus ${got_corpus:-none}, $world_rel has world $world_sha and dev corpus $world_corpus_sha"
  echo "[build-gbrain-image] set world $world_rel: image records world ${world_sha:0:12} and dev corpus ${world_corpus_sha:0:12}, both match"
fi
echo "[build-gbrain-image] $build_target image $(docker image inspect -f '{{.Id}}' "$tag") gbrain $(jq -r '.gbrain_commit' "$out/image.json" | cut -c1-12) ($(jq -r '.gbrain_version' "$out/image.json"))"
[ "$embedded" = 1 ] || exit 0

[ -n "${OPENAI_API_KEY:-}" ] || { echo "HE-PROXY-001 OPENAI_API_KEY is not set in this shell; the metering proxy needs it to forward embedding calls (the container never sees it)" >&2; exit 2; }
echo "[build-gbrain-image] builder target" 
docker build --build-arg "GBRAIN_COMMIT=$gbrain" --target builder -t "$tag-builder" -f gbrain/Dockerfile . >> "$log" 2>&1 || fail "docker build of the builder target failed"

run_id="gbrain-image-embed-$(date -u +%Y%m%dT%H%M%SZ)"
ledger="$out/ledger.sqlite"
usage="$out/proxy-usage.ndjson"
# The proxy listens on the docker bridge gateway (what host.docker.internal resolves to in the build container), never on
# every interface, with a control token; the build's slot is bound before the first call, since the proxy forwards
# nothing for an unbound slot (2026-10-28).
gateway=${HE_CONTAINER_HOST_IP:-$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')}
[[ "$gateway" =~ ^[0-9]+(\.[0-9]+){3}$ ]] && [ "$gateway" != 0.0.0.0 ] || fail "HE-PROXY-004 docker network inspect bridge gave no gateway address ('$gateway'); set HE_CONTAINER_HOST_IP"
port=$(bun -e 'const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); console.log(s.port); s.stop(true);')
control=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)
bun runner/proxy/metering-proxy.ts --listen "$gateway:$port" --budget-ledger "$ledger" --lease-usd 1 --run-id "$run_id" \
  --usage-log "$usage" --allow-models "$model" --new-run --control-token "$control" >> "$out/proxy.log" 2>&1 &
proxy_pid=$!
for _ in $(seq 1 100); do curl -sf "http://$gateway:$port/__proxy/status" >/dev/null 2>&1 && break; sleep 0.1; done
curl -sf "http://$gateway:$port/__proxy/status" >/dev/null || { echo "HE-PROXY-003 the metering proxy did not start; see $out/proxy.log" >&2; exit 2; }
curl -sf -X POST "http://$gateway:$port/__proxy/bind" -H 'content-type: application/json' -H "x-proxy-control: $control" -d '{"slot":"gbrain-image","key":"gbrain-image"}' >/dev/null \
  || { echo "HE-PROXY-003 could not bind the gbrain-image slot; see $out/proxy.log" >&2; exit 2; }
echo "[build-gbrain-image] metering proxy on $gateway:$port, lease \$1 as $run_id in $ledger, slot gbrain-image bound"

for split in dev heldout; do
  dest="$brains/$split-embedded"
  rm -rf "$dest" && mkdir -p "$dest"
  echo "[build-gbrain-image] embedded brain $split -> $dest"
  # The brain is built at /brain inside the container, bind-mounted from the host: the path the sidecar serves from.
  docker run --rm --user "$(id -u):$(id -g)" --add-host host.docker.internal:host-gateway \
    -e "OPENAI_BASE_URL=http://host.docker.internal:$port/gbrain-image/openai" -e HOME=/tmp \
    -v "$dest:/brain" --entrypoint bun "$tag-builder" /opt/sidecar/gbrain/build-brain.ts --split "$split" --embeddings "$model" \
    --corpus /opt/corpus --world /opt/sidecar/world/seed/world.json --out /brain --staging /tmp/staging \
    --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$(jq -r '.gbrain_commit' "$out/image.json")" --corpus-commit "$(jq -r '.corpus.commit' gbrain/pin.json)" \
    >> "$log" 2>&1 || fail "build-brain.ts --embeddings for $split failed (proxy log $out/proxy.log)"
  [ -s "$dest/manifest.json" ] || fail "no manifest.json for the $split embedded brain"
done

# Close the lease and read its summary, then record the spend in each manifest.
kill -TERM "$proxy_pid"; wait "$proxy_pid" || true; proxy_pid=
summary=$(bun runner/proxy/metering-proxy.ts summary --budget-ledger "$ledger" --run-id "$run_id")
echo "[build-gbrain-image] embedding spend: $summary"
for split in dev heldout; do
  dest="$brains/$split-embedded"
  # Per-split usage: the usage lines carry the slot (gbrain-image) and not the split, so each manifest records the run's
  # total and the split's share by request order is not separable; the total is what the lane cap counts.
  jq --argjson s "$summary" '.embeddings.usage = {requests: $s.requests, usd: $s.committed_usd, run_id: $s.run_id, note: "whole-run total for both embedded brains, from the proxy ledger"}
     | .embeddings.usage.input_tokens = ($s.input_tokens // null)' "$dest/manifest.json" > "$dest/manifest.json.tmp" && mv "$dest/manifest.json.tmp" "$dest/manifest.json"
done
usage_tokens=$(jq -s '[.[] | select(.outcome == "forwarded") | .input_tokens // 0] | add // 0' "$usage" 2>/dev/null || echo 0)
for split in dev heldout; do
  jq --argjson t "$usage_tokens" '.embeddings.usage.input_tokens = $t' "$brains/$split-embedded/manifest.json" > "$brains/$split-embedded/manifest.json.tmp" && mv "$brains/$split-embedded/manifest.json.tmp" "$brains/$split-embedded/manifest.json"
done
if [ "$brains" != "$out/brains" ]; then rm -rf "$out/brains" && mkdir -p "$out" && cp -r "$brains" "$out/brains"; fi

echo "[build-gbrain-image] embedded target -> $tag"
docker build --build-arg "GBRAIN_COMMIT=$gbrain" "${hermes_args[@]}" --target embedded -t "$tag" -f gbrain/Dockerfile . >> "$log" 2>&1 || fail "docker build of the embedded target failed"
echo "[build-gbrain-image] embedded image $(docker image inspect -f '{{.Id}}' "$tag"); brains: $(docker run --rm --entrypoint ls "$tag" /brains | tr '\n' ' ')"
