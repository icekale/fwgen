# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM node:22-bookworm-slim AS server-deps
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Builds run inside bubblewrap. The overlay support they rely on needs version 0.11
# or newer, which Ubuntu 24.04 does not package, so it is built from source.
FROM ubuntu:24.04 AS bwrap
ARG BWRAP_VERSION=0.13.1
ARG BWRAP_SHA256=0e85c8702248b8dd64144f594147553650cdd0e4c951690345faace79c217c4d
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl gcc libc6-dev libcap-dev meson ninja-build pkg-config xz-utils \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL -o bwrap.tar.xz \
      "https://github.com/containers/bubblewrap/releases/download/v${BWRAP_VERSION}/bubblewrap-${BWRAP_VERSION}.tar.xz" \
 && echo "${BWRAP_SHA256}  bwrap.tar.xz" | sha256sum -c - \
 && tar -xf bwrap.tar.xz --strip-components=1 \
 && meson setup _build -Dman=disabled -Dselinux=disabled -Dtests=false --buildtype=release \
 && ninja -C _build

# ImageBuilder ships prebuilt host tools, so the runtime needs a recent glibc
# plus the usual OpenWrt build prerequisites. genisoimage is the mkisofs that the
# x86 ISO images are made with; ImageBuilder does not bring its own.
FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bzip2 ca-certificates cpio curl diffutils file findutils g++ gawk gcc genisoimage gettext git gzip \
      libc6-dev libcap2 libncurses-dev libssl-dev make openssl patch perl python3 python3-setuptools \
      qemu-utils rsync tar unzip util-linux wget xsltproc xz-utils zlib1g-dev zstd \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin fwgen \
 && mkdir -p /data && chown fwgen:fwgen /data
COPY --from=web /usr/local/bin/node /usr/local/bin/node
COPY --from=bwrap /src/_build/bwrap /usr/local/bin/bwrap

WORKDIR /app
COPY --from=server-deps /src/server/node_modules ./server/node_modules
COPY server/package.json ./server/
COPY server/src ./server/src
COPY --from=web /src/web/dist ./web/dist

ENV NODE_ENV=production \
    FWGEN_HOST=0.0.0.0 \
    FWGEN_PORT=8787 \
    FWGEN_DATA_DIR=/data \
    FWGEN_WEB_DIR=/app/web/dist
USER fwgen
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.FWGEN_PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
WORKDIR /app/server
CMD ["node", "src/main.ts"]
