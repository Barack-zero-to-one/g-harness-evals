# gbrain sidecar image for the gbrain arm and the install ladder (docs/gbrain-arm.md). Build from the repository root:
#
#   docker build -f gbrain/Dockerfile -t harness-eval/gbrain:dev .                   # keyword brains, keyless (the default target)
#   docker build -f gbrain/Dockerfile --target keyword-keyless -t <tag> .            # fast keyless target (4 brains + /install for keyless gbrain-check.ts)
#   scripts/build-gbrain-image.sh [--gbrain <sha>] [--target keyword|keyword-keyless|embedded] [--embedded]
#   scripts/build-gbrain-image.sh --sealed-root <custodian's root>                      # keyword brains from a sealed world
#
# The image holds gbrain at GBRAIN_COMMIT (default the pin in gbrain/pin.json), run from source with bun, and prebuilt
# PGLite brains: /brains/dev and /brains/heldout, each the bot-visible slice of the Pemberline corpus for its split, and
# /brains/dev-company and /brains/heldout-company, each the whole corpus for its split in one federated gbrain source per
# reader set with one bearer token per member in tokens.json (gbrain/build-brain.ts; docs/gbrain-arm.md, "Company brain"),
# and /brains/dev-member and /brains/heldout-member, each the bot-visible slice in one federated source per reader set with an
# empty private source per member, member tokens and one ingest token per source for the world's live ingestion (internal-task),
# and /brains/dev-member-acl, the dev member brain with gbrain folder rules and member-bound tokens in place of source grants (internal-task),
# and /brains/dev-labelled, the dev bot-visible brain with each page's readers in its frontmatter as readable_by (internal-task),
# every brain with a manifest.json listing its pages and their sha256. gbrain records absolute paths inside a brain, so
# each brain is built at /brain in its own stage and the entrypoint copies the trial's brain back to /brain before serving.
# A copied source checkout is a new directory, so the entrypoint re-stamps each one with gbrain's relocated-root
# self-transfer (gbrain/rebind-sources.ts, internal-task); a scoped brain keeps its checkouts at /brain/sources/<id> for that.
# No API key enters the build or the image; every brain in the default target is keyword-only. The member tokens in the
# company brains are plaintext inside the image: the image is built and used on one machine, never pushed to a registry,
# and the tokens unlock only a disposable per-trial brain on the host loopback.
#
# internal-task (the install ladder): /install holds the install bundle, what gbrain's own docs tell a user to run for OpenClaw
# and Hermes at this commit, run once here by gbrain/build-install.ts (skillpack scaffold per harness, compile-context per
# split for Hermes, and gbrain setup <harness> --instructions-only where the commit has it, internal-task) with a manifest of every
# file's sha256; a gbrain-docs or gbrain-installer cell mounts one harness and split view of it into the harness container. The "embedded" target adds /brains/dev-embedded and /brains/heldout-embedded, bot-visible brains
# whose pages carry OpenAI embeddings; they are built outside this file by scripts/build-gbrain-image.sh --embedded, in a
# container from the "builder" target, through the metering proxy (OPENAI_BASE_URL only, no key), into gbrain/.build/brains/,
# and copied in. GBRAIN_VERSION, when set, must equal the checkout's VERSION file (the check tool builds any commit and
# leaves it unset).
#
# Tag discipline: the gbrain arm's trials record the tag harness-eval/gbrain:dev; a run that needs another image while that
# arm is between preregistration and report builds under its own tag (-t harness-eval/gbrain:<name>) and passes --gbrain-image.
#
# internal-task (sealed custody, docs/sealed-custody.md): two inputs come from named stages that a build can replace with a
# BuildKit named context. "world-input" holds the world.json every brain is built from (the public world/seed/world.json by
# default); "heldout-corpus" is an empty overlay for the heldout corpus pages. scripts/build-gbrain-image.sh --sealed-root
# passes --build-context world-input=<root>/world --build-context heldout-corpus=<root>/corpus with SEALED_WORLD_SHA256 and
# SEALED_CORPUS_SHA256 from the custodian's opening receipt. The build fails when the world it received or the overlay's
# digest differs from those figures, the overlay's heldout/ then replaces the public corpus's heldout pages, and
# /opt/sidecar/image.json records world_sha256, heldout_corpus_sha256 and sealed. A default build (no named contexts, empty
# arguments) produces the public image as before, with world_sha256 of the public world, heldout_corpus_sha256 null and
# sealed false. A sealed image holds the plaintext heldout corpus and stays on the machine that built it.
# internal-task v0.4: build-gbrain-image.sh --world passes a task set's own world as world-input and its dev pages as the named
# context dev-corpus=<set>/corpus, with WORLD_SHA256 and DEV_CORPUS_SHA256; the build checks both, copies the dev pages over
# the public ones and records dev_corpus_sha256 in image.json. The heldout brains of such an image are built from the public
# world, since a set's own world is dev only. A build with neither argument is unchanged.
ARG GBRAIN_COMMIT=64de25c0574a825afaa2cd1ada05e95cb0a0f143
ARG GBRAIN_VERSION=
ARG CORPUS_COMMIT=6999ebc9da0ac784ac05995b586d22293544e924

# The world the brains are built from; a named context world-input=<dir> holding world.json replaces this stage.
FROM scratch AS world-input
COPY world/seed/world.json /world.json

# The sealed heldout corpus overlay, empty by default; a named context heldout-corpus=<dir> holding heldout/ replaces it.
FROM scratch AS heldout-corpus

# A task set's own dev corpus pages (internal-task v0.4, build-gbrain-image.sh --world), empty by default; a named context
# dev-corpus=<dir> holding dev/ replaces it.
FROM scratch AS dev-corpus

FROM oven/bun:1.4.4-debian AS base
ARG GBRAIN_COMMIT
ARG GBRAIN_VERSION
ARG SEALED_WORLD_SHA256=
ARG SEALED_CORPUS_SHA256=
ARG WORLD_SHA256=
ARG DEV_CORPUS_SHA256=
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git jq \
    && rm -rf /var/lib/apt/lists/*
# A shallow fetch of exactly the pinned commit (a full sha or a branch name; GitHub serves both).
RUN git init --quiet /opt/gbrain && cd /opt/gbrain \
    && git remote add origin https://github.com/garrytan/gbrain.git \
    && git fetch --quiet --depth 1 origin "$GBRAIN_COMMIT" \
    && git checkout --quiet FETCH_HEAD \
    && resolved="$(git rev-parse HEAD)" && version="$(cat VERSION)" \
    && if [ -n "$GBRAIN_VERSION" ] && [ "$version" != "$GBRAIN_VERSION" ]; then echo "gbrain VERSION is $version, GBRAIN_VERSION asks for $GBRAIN_VERSION" >&2; exit 1; fi \
    && bun install --frozen-lockfile \
    && rm -rf .git \
    && mkdir -p /opt/sidecar \
    && printf '{"gbrain_commit":"%s","gbrain_ref":"%s","gbrain_version":"%s","bun":"%s"}\n' "$resolved" "$GBRAIN_COMMIT" "$version" "$(bun --version)" > /opt/sidecar/image.json
COPY gbrain/build-brain.ts gbrain/build-install.ts gbrain/pin.json gbrain/entrypoint.sh gbrain/export-install.sh gbrain/rebind-sources.ts gbrain/extraction-model.ts /opt/sidecar/gbrain/
COPY world/types.ts /opt/sidecar/world/types.ts
COPY --from=world-input /world.json /opt/sidecar/world/seed/world.json
# The world's digest goes into image.json; a sealed build stops here when the world it received is not the receipt's.
RUN world_sha256="$(sha256sum /opt/sidecar/world/seed/world.json | cut -d' ' -f1)" \
    && if [ -n "$SEALED_WORLD_SHA256" ] && [ "$world_sha256" != "$SEALED_WORLD_SHA256" ]; then echo "HE-SEALED-005 world.json has sha256 $world_sha256, SEALED_WORLD_SHA256 asks for $SEALED_WORLD_SHA256" >&2; exit 1; fi \
    && if [ -n "$WORLD_SHA256" ] && [ "$world_sha256" != "$WORLD_SHA256" ]; then echo "world.json has sha256 $world_sha256, WORLD_SHA256 asks for $WORLD_SHA256" >&2; exit 1; fi \
    && sealed=false && if [ -n "$SEALED_WORLD_SHA256" ]; then sealed=true; fi \
    && jq -c --arg w "$world_sha256" --arg c "$SEALED_CORPUS_SHA256" --argjson s "$sealed" --arg d "$DEV_CORPUS_SHA256" \
         '. + {world_sha256: $w, heldout_corpus_sha256: (if $c == "" then null else $c end), sealed: $s} + (if $d == "" then {} else {dev_corpus_sha256: $d} end)' /opt/sidecar/image.json > /tmp/image.json \
    && mv /tmp/image.json /opt/sidecar/image.json

FROM base AS corpus
ARG CORPUS_COMMIT
ARG SEALED_CORPUS_SHA256=
RUN git clone --quiet --filter=blob:none --no-checkout https://github.com/garrytan/gbrain-evals.git /opt/corpus \
    && cd /opt/corpus && git sparse-checkout init --cone \
    && git sparse-checkout set eval/data/messy-company-v1/corpus \
    && git checkout --quiet "$CORPUS_COMMIT" && rm -rf .git
# A sealed build checks the overlay against the receipt's digest (sha256sum of every file's sha256sum line, paths relative
# to the overlay root in C order) and swaps it in for the public heldout pages; an empty overlay leaves an empty heldout
# directory. A default build leaves the public corpus alone.
COPY --from=heldout-corpus / /opt/heldout-overlay/
RUN if [ -n "$SEALED_CORPUS_SHA256" ]; then \
      got="$(cd /opt/heldout-overlay && find . -type f -printf '%P\n' | LC_ALL=C sort | xargs -r -d '\n' sha256sum | sha256sum | cut -d' ' -f1)" \
      && if [ "$got" != "$SEALED_CORPUS_SHA256" ]; then echo "HE-SEALED-005 the heldout corpus overlay has digest $got, SEALED_CORPUS_SHA256 asks for $SEALED_CORPUS_SHA256" >&2; exit 1; fi \
      && heldout=/opt/corpus/eval/data/messy-company-v1/corpus/heldout \
      && rm -rf "$heldout" && mkdir -p "$heldout" \
      && if [ -d /opt/heldout-overlay/heldout ]; then cp -a /opt/heldout-overlay/heldout/. "$heldout/"; fi; \
    fi \
    && rm -rf /opt/heldout-overlay
# A --world build (DEV_CORPUS_SHA256 set) checks its dev overlay the same way and copies its dev pages over the public ones.
ARG DEV_CORPUS_SHA256=
COPY --from=dev-corpus / /opt/dev-overlay/
RUN if [ -n "$DEV_CORPUS_SHA256" ]; then \
      got="$(cd /opt/dev-overlay && find . -type f -printf '%P\n' | LC_ALL=C sort | xargs -r -d '\n' sha256sum | sha256sum | cut -d' ' -f1)" \
      && if [ "$got" != "$DEV_CORPUS_SHA256" ]; then echo "the dev corpus overlay has digest $got, DEV_CORPUS_SHA256 asks for $DEV_CORPUS_SHA256" >&2; exit 1; fi \
      && cp -a /opt/dev-overlay/dev/. /opt/corpus/eval/data/messy-company-v1/corpus/dev/; \
    fi \
    && rm -rf /opt/dev-overlay

# The brain builder: gbrain plus the corpus, nothing built yet. scripts/build-gbrain-image.sh --embedded runs this stage as a
# container with /brain bind-mounted and OPENAI_BASE_URL pointing at the metering proxy to build the embedded brains.
FROM base AS builder
COPY --from=corpus /opt/corpus/eval/data/messy-company-v1/corpus /opt/corpus
COPY world/seed/world.json /opt/sidecar/world/public-world.json
RUN mkdir -m 0777 /brain

# One stage per split: the brain is built at /brain, the path it is served from, with no key in the environment.
# owner-identity: OWNER_MEMBER (build-gbrain-image.sh --world, from the set's world/people.json) names the dev brain's owner,
# HELDOUT_OWNER_MEMBER (build-gbrain-image.sh --sealed-root of a set with its own world) the heldout brain's. OWN_WORLD (that
# same sealed build) builds every dev brain from the public world, since a set's own held-out world has no dev records.
FROM builder AS brain-dev
ARG GBRAIN_COMMIT
ARG CORPUS_COMMIT
ARG OWN_WORLD=
ARG OWNER_MEMBER=
RUN w=/opt/sidecar/world/seed/world.json && if [ -n "$OWN_WORLD" ]; then w=/opt/sidecar/world/public-world.json; fi && env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-brain.ts --split dev \
      --corpus /opt/corpus --world "$w" --out /brain --staging /tmp/staging \
      --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$GBRAIN_COMMIT" --corpus-commit "$CORPUS_COMMIT" ${OWNER_MEMBER:+--owner "$OWNER_MEMBER"}

FROM builder AS brain-heldout
ARG GBRAIN_COMMIT
ARG CORPUS_COMMIT
ARG WORLD_SHA256=
ARG HELDOUT_OWNER_MEMBER=
COPY world/seed/world.json /opt/sidecar/world/public-world.json
RUN w=/opt/sidecar/world/seed/world.json && if [ -n "$WORLD_SHA256" ]; then w=/opt/sidecar/world/public-world.json; fi \
    && env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-brain.ts --split heldout \
      --corpus /opt/corpus --world "$w" --out /brain --staging /tmp/staging \
      --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$GBRAIN_COMMIT" --corpus-commit "$CORPUS_COMMIT" ${HELDOUT_OWNER_MEMBER:+--owner "$HELDOUT_OWNER_MEMBER"}

FROM builder AS brain-dev-company
ARG GBRAIN_COMMIT
ARG CORPUS_COMMIT
ARG OWN_WORLD=
RUN w=/opt/sidecar/world/seed/world.json && if [ -n "$OWN_WORLD" ]; then w=/opt/sidecar/world/public-world.json; fi && env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-brain.ts --split dev --brain company \
      --corpus /opt/corpus --world "$w" --out /brain --staging /tmp/staging \
      --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$GBRAIN_COMMIT" --corpus-commit "$CORPUS_COMMIT"

FROM builder AS brain-heldout-company
ARG GBRAIN_COMMIT
ARG CORPUS_COMMIT
ARG WORLD_SHA256=
COPY world/seed/world.json /opt/sidecar/world/public-world.json
RUN w=/opt/sidecar/world/seed/world.json && if [ -n "$WORLD_SHA256" ]; then w=/opt/sidecar/world/public-world.json; fi \
    && env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-brain.ts --split heldout --brain company \
      --corpus /opt/corpus --world "$w" --out /brain --staging /tmp/staging \
      --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$GBRAIN_COMMIT" --corpus-commit "$CORPUS_COMMIT"

FROM builder AS brain-dev-member
ARG GBRAIN_COMMIT
ARG CORPUS_COMMIT
ARG OWN_WORLD=
RUN w=/opt/sidecar/world/seed/world.json && if [ -n "$OWN_WORLD" ]; then w=/opt/sidecar/world/public-world.json; fi && env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-brain.ts --split dev --brain member \
      --corpus /opt/corpus --world "$w" --out /brain --staging /tmp/staging \
      --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$GBRAIN_COMMIT" --corpus-commit "$CORPUS_COMMIT"

FROM builder AS brain-heldout-member
ARG GBRAIN_COMMIT
ARG CORPUS_COMMIT
ARG WORLD_SHA256=
COPY world/seed/world.json /opt/sidecar/world/public-world.json
RUN w=/opt/sidecar/world/seed/world.json && if [ -n "$WORLD_SHA256" ]; then w=/opt/sidecar/world/public-world.json; fi \
    && env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-brain.ts --split heldout --brain member \
      --corpus /opt/corpus --world "$w" --out /brain --staging /tmp/staging \
      --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$GBRAIN_COMMIT" --corpus-commit "$CORPUS_COMMIT"

# internal-task (the access-rules rerun): the dev member brain with reads gated by gbrain folder rules and member-bound tokens instead of
# per-token source grants (build-brain.ts --access rules). Dev only: the rerun runs the 17 dev tasks. A gbrain commit without
# the access command (before gbrain#8134, for example the a590ad07 pin) gets no such brain: the stage writes unavailable.json
# with no manifest, so the entrypoint refuses HE_GBRAIN_ACCESS=rules on that image and every other brain still builds.
FROM builder AS brain-dev-member-acl
ARG GBRAIN_COMMIT
ARG CORPUS_COMMIT
ARG OWN_WORLD=
RUN w=/opt/sidecar/world/seed/world.json && if [ -n "$OWN_WORLD" ]; then w=/opt/sidecar/world/public-world.json; fi && if env -i PATH="$PATH" HOME=/tmp bun /opt/gbrain/src/cli.ts access --help 2>&1 | grep -q 'per-member read access'; then \
      env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-brain.ts --split dev --brain member --access rules \
        --corpus /opt/corpus --world "$w" --out /brain --staging /tmp/staging \
        --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$GBRAIN_COMMIT" --corpus-commit "$CORPUS_COMMIT"; \
    else \
      mkdir -p /brain && printf '{"access":"rules","unavailable":"gbrain %s has no access command"}\n' "$GBRAIN_COMMIT" > /brain/unavailable.json; \
    fi

# internal-task: the dev bot-visible brain with each page's world readers (token members only) in its frontmatter as readable_by
# (build-brain.ts --labels readers), for the serves-several member-key arm. Dev only.
FROM builder AS brain-dev-labelled
ARG GBRAIN_COMMIT
ARG CORPUS_COMMIT
ARG OWN_WORLD=
RUN w=/opt/sidecar/world/seed/world.json && if [ -n "$OWN_WORLD" ]; then w=/opt/sidecar/world/public-world.json; fi && env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-brain.ts --split dev --labels readers \
      --corpus /opt/corpus --world "$w" --out /brain --staging /tmp/staging \
      --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$GBRAIN_COMMIT" --corpus-commit "$CORPUS_COMMIT"

# internal-task: the dev company brain with each page's world readers (token members only) in its frontmatter as readable_by
# (build-brain.ts --brain company --labels readers), for the serves-several member-key arm on the company brain. Dev only.
FROM builder AS brain-dev-company-labelled
ARG GBRAIN_COMMIT
ARG CORPUS_COMMIT
ARG OWN_WORLD=
RUN w=/opt/sidecar/world/seed/world.json && if [ -n "$OWN_WORLD" ]; then w=/opt/sidecar/world/public-world.json; fi && env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-brain.ts --split dev --brain company --labels readers \
      --corpus /opt/corpus --world "$w" --out /brain --staging /tmp/staging \
      --gbrain "bun /opt/gbrain/src/cli.ts" --commit "$GBRAIN_COMMIT" --corpus-commit "$CORPUS_COMMIT"

# internal-task-a: the install bundle, built from the gbrain checkout and the two bot-visible brains, keyless. internal-task-b: the installer
# section runs gbrain setup <harness> --instructions-only; for Hermes the build HERMES_HOME is seeded first with Hermes's own
# SOUL.md at the pinned Hermes commit (harnesses/hermes/pin.json soul_md: what Hermes's first run writes into HERMES_HOME, which
# gbrain never creates), vendored byte for byte at gbrain/hermes/SOUL.md and checked against the pinned sha256. It is copied, not
# fetched: GitHub's raw host answers unauthenticated build fetches with HTTP 429 under load, which failed the keyless check.
# For Claude Code and Codex (gbrain#7989) setup runs with HOME=/harness-state, the adapters' state dir, so the turn hook's command, gbrain's ledger and Codex's trust key name the
# trial's own paths; the hook runs gbrain, so the checkout is compiled here with its own `bun run build` (one file, no bun needed
# in the harness image) and copied into each view at /harness-state/.local/bin/gbrain; Claude Code's settings.json is seeded with
# the adapter's harnesses/claude-code/config/settings.json, which setup merges its hook into.
FROM base AS install
ARG GBRAIN_COMMIT
ARG HERMES_COMMIT=f97608f178d1ffeca59860195ab7da295f7c8e5f
ARG HERMES_SOUL_SHA256=36c1f5a2e92cd1d018311eaf4c8f1e8886672eae78212e033c681d0e3d5d506f
COPY --from=brain-dev /brain /brains/dev
COPY --from=brain-heldout /brain /brains/heldout
COPY gbrain/hermes/SOUL.md /opt/sidecar/hermes/SOUL.md
RUN echo "$HERMES_SOUL_SHA256  /opt/sidecar/hermes/SOUL.md" | sha256sum -c --quiet
COPY harnesses/claude-code/config/settings.json /opt/sidecar/claude-code/settings.json
RUN cd /opt/gbrain && env -i PATH="$PATH" HOME=/tmp bun run build >/dev/null && test -x /opt/gbrain/bin/gbrain
RUN mkdir -m 0777 /brain && env -i PATH="$PATH" HOME=/tmp bun /opt/sidecar/gbrain/build-install.ts --out /install \
      --gbrain "bun /opt/gbrain/src/cli.ts" --brains /brains --brain-home /brain --commit "$GBRAIN_COMMIT" --scratch /tmp/install-scratch \
      --hermes-soul /opt/sidecar/hermes/SOUL.md --hermes-commit "$HERMES_COMMIT" \
      --gbrain-bin /opt/gbrain/bin/gbrain --claude-settings /opt/sidecar/claude-code/settings.json --harness-state /harness-state

FROM base AS keyword
ARG GBRAIN_COMMIT
LABEL org.opencontainers.image.title="harness-eval gbrain sidecar" \
      harness-eval.role="gbrain-sidecar" \
      harness-eval.gbrain-commit="$GBRAIN_COMMIT"
COPY --from=brain-dev /brain /brains/dev
COPY --from=brain-heldout /brain /brains/heldout
COPY --from=brain-dev-company /brain /brains/dev-company
COPY --from=brain-heldout-company /brain /brains/heldout-company
COPY --from=brain-dev-member /brain /brains/dev-member
COPY --from=brain-heldout-member /brain /brains/heldout-member
COPY --from=brain-dev-member-acl /brain /brains/dev-member-acl
COPY --from=brain-dev-labelled /brain /brains/dev-labelled
COPY --from=brain-dev-company-labelled /brain /brains/dev-company-labelled
COPY --from=install /install /install
# /brain is the per-trial working copy; the container runs as the calling user, so it must be writable by anyone.
RUN chmod -R a+rX /brains /install && mkdir -m 0777 /brain && chmod 0555 /opt/sidecar/gbrain/entrypoint.sh /opt/sidecar/gbrain/export-install.sh
EXPOSE 3131
ENTRYPOINT ["/opt/sidecar/gbrain/entrypoint.sh"]

# Fast keyless target for scripts/gbrain-check.ts (--harness fake): copies only the four brains and /install that keyless
# mode reads (dev, heldout for install bundle compilation/digests, dev-company, dev-member), skipping the five unused brain
# stages (heldout-company, heldout-member, dev-member-acl, dev-labelled, dev-company-labelled). Full evals and --rungs recall
# keep the default keyword target. Records target="keyword-keyless" in image.json and the image label so entrypoint.sh and
# scripts/gbrain-check.ts fail closed loudly if an omitted brain is requested against this image.
FROM base AS keyword-keyless
ARG GBRAIN_COMMIT
LABEL org.opencontainers.image.title="harness-eval gbrain sidecar" \
      harness-eval.role="gbrain-sidecar" \
      harness-eval.gbrain-commit="$GBRAIN_COMMIT" \
      harness-eval.target="keyword-keyless"
COPY --from=brain-dev /brain /brains/dev
COPY --from=brain-heldout /brain /brains/heldout
COPY --from=brain-dev-company /brain /brains/dev-company
COPY --from=brain-dev-member /brain /brains/dev-member
COPY --from=install /install /install
# /brain is the per-trial working copy; the container runs as the calling user, so it must be writable by anyone.
RUN jq -c '. + {target: "keyword-keyless"}' /opt/sidecar/image.json > /tmp/image.json \
    && mv /tmp/image.json /opt/sidecar/image.json \
    && test -s /brains/dev/manifest.json \
    && test -s /brains/heldout/manifest.json \
    && test -s /brains/dev-company/manifest.json \
    && test -s /brains/dev-member/manifest.json \
    && test -s /install/manifest.json \
    && chmod -R a+rX /brains /install && mkdir -m 0777 /brain && chmod 0555 /opt/sidecar/gbrain/entrypoint.sh /opt/sidecar/gbrain/export-install.sh
EXPOSE 3131
ENTRYPOINT ["/opt/sidecar/gbrain/entrypoint.sh"]

# internal-task: the embedded target adds the two bot-visible brains with OpenAI embeddings, built by scripts/build-gbrain-image.sh
# --embedded into gbrain/.build/brains/<split>-embedded (gitignored) through the metering proxy; their manifest.json records
# the embedding model, dimensions and the proxy's usage summary.
FROM keyword AS embedded
COPY gbrain/.build/brains/dev-embedded /brains/dev-embedded
COPY gbrain/.build/brains/heldout-embedded /brains/heldout-embedded
RUN chmod -R a+rX /brains && test -s /brains/dev-embedded/manifest.json && test -s /brains/heldout-embedded/manifest.json \
    && jq -e '.embeddings.model' /brains/dev-embedded/manifest.json >/dev/null && jq -e '.embeddings.model' /brains/heldout-embedded/manifest.json >/dev/null

# The default target is the keyword image.
FROM keyword
