FROM vitess/lite:v24.0.6-mysql84 AS vitess-bin

FROM debian:trixie-slim

ARG BUN_VERSION=1.3.13

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl unzip libstdc++6 \
    && curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64-baseline.zip" -o /tmp/bun.zip \
    && unzip -oq /tmp/bun.zip -d /tmp/bun \
    && install -m 0755 /tmp/bun/bun-linux-x64-baseline/bun /usr/local/bin/bun \
    && rm -rf /tmp/bun /tmp/bun.zip /var/lib/apt/lists/*

COPY --from=vitess-bin /vt/bin/vtctldclient /usr/local/bin/vtctldclient

WORKDIR /app
RUN printf '{"name":"vitess-savescum-driver","private":true}\n' > /app/package.json \
    && /usr/local/bin/bun add "mysql2@3.14.0"

COPY jakubsokolowski-savescum-0.1.0.tgz /tmp/savescum-sdk.tgz
RUN mkdir -p /app/node_modules/@jakubsokolowski/savescum \
    && tar -xzf /tmp/savescum-sdk.tgz --strip-components=1 -C /app/node_modules/@jakubsokolowski/savescum \
    && rm -f /tmp/savescum-sdk.tgz
COPY oracle.ts /app/oracle.ts
COPY driver.ts /app/driver.ts

ENV TZ=UTC

ENTRYPOINT ["/usr/local/bin/bun", "run", "/app/driver.ts"]
