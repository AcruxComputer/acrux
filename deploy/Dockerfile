# One build of the node for both images. Build context: backend/.
#   docker build -f deploy/Dockerfile --target net -t acrux-net .
#   docker build -f deploy/Dockerfile --target api -t acrux-api .
FROM rust:1-bookworm@sha256:ade39a710ef85f3506cffcfec3e8a24ba090badef1dff2fb798f71d878833fea AS build
WORKDIR /src
COPY node/ node/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/node/target \
    cd node && cargo build --release --locked -p acrux-node && cp target/release/acrux /acrux

# Acrux Net: twelve validators in three hubs behind one gateway.
FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc AS public-genesis
COPY chain/genesis/acrux-net.json /fixture.json
RUN tr -d '\r' < /fixture.json > /genesis.json && echo "4db051c108e1fe6ef7faa616443784ccadea6673122fbb2d38befc0ebaf36a41  /genesis.json" | sha256sum -c -

FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc AS net
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /acrux /usr/local/bin/acrux
COPY --from=public-genesis /genesis.json /app/chain/genesis/acrux-net.json
COPY chain/placements/ /app/chain/placements/
COPY chain/target/deploy/demo_pool.so chain/target/deploy/hub_registry.so /app/chain/target/deploy/
WORKDIR /app/node
ENV ACRUX_BIND=0.0.0.0
EXPOSE 4930 4931 4989
CMD ["acrux", "net", "up", "--store", "/var/lib/acrux/net"]

# The API, with the node binary it runs for the schedule preview and the Fault Lab sandboxes.
FROM node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS api
WORKDIR /app
RUN groupadd --gid 10001 acrux-keeper && useradd --uid 10001 --gid 10001 --create-home acrux-keeper
COPY dist-pack/*.tgz dist-pack/
COPY spec/ spec/
COPY --from=public-genesis /genesis.json chain/genesis/acrux-net.json
COPY chain/placements/ chain/placements/
COPY chain/target/deploy/demo_pool.so chain/target/deploy/hub_registry.so chain/target/deploy/
COPY api/package.json api/package-lock.json api/
RUN cd api && npm ci
COPY api/ api/
RUN cd api && npm run build
COPY --from=build /acrux /app/node/acrux
ENV HOST=0.0.0.0 PORT=4920 ACRUX_BIN=/app/node/acrux ACRUX_NODE_DIR=/app/node LAB_DIR=/tmp/acrux-lab
EXPOSE 4920
CMD ["node", "api/scripts/start-service.mjs", "api"]
