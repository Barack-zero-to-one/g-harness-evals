# The model works with no network but the metering proxy, so what the project's tests need is fetched here.
RUN cd /apm && uv run --reinstall-package apm-cli python -c 'import apm_cli' && mkdir -p /etc/uv && printf 'offline = true\n' > /etc/uv/uv.toml
