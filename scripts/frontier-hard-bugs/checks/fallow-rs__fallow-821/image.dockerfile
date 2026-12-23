# The model works with no network but the metering proxy, so what the project's tests need is fetched here.
RUN cd /fallow && cargo fetch --locked
