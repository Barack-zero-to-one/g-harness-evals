# The model works with no network but the metering proxy, so what the project's tests need is fetched here.
RUN cd /marimo && uv run --group test pytest -q --color=no tests/_lint/test_validate_graph.py tests/_runtime/test_dataflow.py && mkdir -p /etc/uv && printf 'offline = true\n' > /etc/uv/uv.toml
