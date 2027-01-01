# Muse Code or Grok Build for a connect trial (docs/connect-trial.md): a plain computer with Node, git and curl, and the
# assistant's own program from its maker's download address. The program is proprietary and is never in this repository.
# It sits in /usr/local/bin as on any computer: an assistant that looks up its own program shouldn't land in the trial's folder.
# Built by scripts/connect/images.sh.
FROM node:24-bookworm-slim
ARG HARNESS
ARG COMMAND
ARG VERSION
ARG URL
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git curl jq ripgrep procps unzip \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /opt/harness /workspace /harness-state \
    && curl -fsSL --retry 3 "$URL" -o "/usr/local/bin/$COMMAND" && chmod 0755 "/usr/local/bin/$COMMAND" \
    && "/usr/local/bin/$COMMAND" --version | tee /dev/stderr | grep -qF "$VERSION" \
    && node -e 'const fs = require("fs"), [harness, command, version] = process.argv.slice(1); const sha256 = require("crypto").createHash("sha256").update(fs.readFileSync("/usr/local/bin/" + command)).digest("hex"); fs.writeFileSync("/opt/harness/pin.json", JSON.stringify({ harness, command, version, sha256 }, null, 2) + "\n")' "$HARNESS" "$COMMAND" "$VERSION"
COPY adapter.mjs /opt/harness/adapter.mjs
ENV HOME=/harness-state
WORKDIR /workspace
LABEL harness-eval.version="$VERSION"
ENTRYPOINT ["node", "/opt/harness/adapter.mjs"]
CMD ["serve"]
