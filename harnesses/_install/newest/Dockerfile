# One harness image with its CLI at another version, for connect trials (docs/connect-trial.md): the harness's own image, the npm
# package at VERSION on top, and the image's pin.json naming that version, since the adapters refuse a CLI that isn't the pinned
# one (and for Codex no model mapped to an older one, which a newer CLI knows itself). The repository's pins stay as they are. Built by scripts/connect/images.sh.
ARG BASE
FROM ${BASE}
ARG PACKAGE
ARG VERSION
ARG PREFIX=/opt/harness
RUN npm install -g --prefix "$PREFIX" --allow-scripts="$PACKAGE" --no-audit --no-fund "$PACKAGE@$VERSION" \
    && npm cache clean --force \
    && node -e 'const fs = require("fs"), f = "/opt/harness/pin.json", p = JSON.parse(fs.readFileSync(f)); p.version = process.argv[1]; if (p.codex_config) p.codex_config.behaves_as = {}; fs.writeFileSync(f, JSON.stringify(p, null, 2) + "\n")' "$VERSION"
LABEL harness-eval.version="$VERSION"
