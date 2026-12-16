# Minimal 7-model MCP tool-calling baseline for the Knowing-Doing Gap Benchmark.
# Isolated from harnesses/harness-zero/ so frozen harness-zero pins remain untouched.
FROM oven/bun:1.4.3-slim@sha256:14a223fa35747ec728bce300ef85888bc5f7958164d15bbba6a54b22b52a3288
LABEL org.opencontainers.image.title="harness-eval Knowing-Doing Minimal Baseline" \
      harness-eval.harness="knowing-doing-min" \
      harness-eval.version="bun-1.4.3" \
      harness-eval.topology="in-container"

COPY min-harness.ts adapter.sh pin.json Dockerfile /opt/harness/
RUN test "$(bun --version)" = "1.4.3" \
    && chmod 0555 /opt/harness/adapter.sh && chmod -R a-w /opt/harness \
    && mkdir -p /workspace /harness-state && chmod 0777 /workspace /harness-state

ENV HOME=/harness-state CI=1 TERM=dumb NO_COLOR=1
WORKDIR /workspace
ENTRYPOINT ["/opt/harness/adapter.sh"]
CMD ["run"]
