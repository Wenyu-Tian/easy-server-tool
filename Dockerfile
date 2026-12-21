# syntax=docker/dockerfile:1
#
# NEBULA Console — multi-stage container image
#   stage web:     builds the Vite/React SPA (dist/web + embedded webui_dist)
#   stage build:   compiles the static Go binary (pure Go SQLite, CGO disabled)
#   stage runtime: minimal Alpine image, non-root user 10001, /data volume
#
# Build:
#   docker build -t nebula-console:latest .
#   docker build --build-arg VERSION=1.2.3 -t nebula-console:1.2.3 .
#
# Build args (optional):
#   VERSION=1.0.0
#   GOPROXY=https://proxy.golang.org,direct      # e.g. https://goproxy.io,direct or https://goproxy.cn,direct
#   NPM_REGISTRY=https://registry.npmjs.org     # e.g. https://registry.npmmirror.com
#
# Run:
#   docker run -d --name nebula -p 3000:3000 \
#     -e CONSOLE_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
#     -v nebula-data:/data nebula-console:latest

ARG NODE_IMAGE=node:24-alpine
ARG GO_IMAGE=golang:1.27
ARG RUNTIME_IMAGE=alpine:3.20

# ---------------------------------------------------------------------------
# 1. Web UI (Vite 8 + React 19 -> dist/web, synced into go:embed directories)
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS web
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /src

COPY package.json package-lock.json ./
# --replace-registry-host=always makes npm ignore the npmmirror URLs recorded
# in package-lock.json and fetch from NPM_REGISTRY instead.
RUN npm config set registry "${NPM_REGISTRY}" \
    && npm ci --no-audit --no-fund --replace-registry-host=always

COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
COPY components ./components
COPY lib ./lib
COPY public ./public
COPY scripts/sync-webui.mjs scripts/sync-desktop-web.mjs ./scripts/

# vite build -> dist/web, then sync into cmd/nebula/webui_dist + cmd/nebula-desktop/webui_dist
RUN npm run build:web \
    && node scripts/sync-desktop-web.mjs \
    && test -f cmd/nebula/webui_dist/index.html \
    && test -f cmd/nebula-desktop/webui_dist/index.html

# ---------------------------------------------------------------------------
# 2. Go build (static, CGO_ENABLED=0; pure-Go modernc.org/sqlite)
# ---------------------------------------------------------------------------
FROM ${GO_IMAGE} AS build
ARG VERSION=1.0.0
ARG GOPROXY=https://proxy.golang.org,direct
ENV CGO_ENABLED=0 \
    GOPROXY=${GOPROXY} \
    GOTOOLCHAIN=local

WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY cmd ./cmd
COPY internal ./internal

# Embedded SPA from the web stage (replaces the placeholder-only directories).
COPY --from=web /src/cmd/nebula/webui_dist ./cmd/nebula/webui_dist
COPY --from=web /src/cmd/nebula-desktop/webui_dist ./cmd/nebula-desktop/webui_dist

RUN test -f cmd/nebula/webui_dist/index.html \
    && go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/nebula ./cmd/nebula \
    && ls -lh /out/nebula

# ---------------------------------------------------------------------------
# 3. Runtime (Alpine; busybox wget + bundled CA certs; non-root 10001:10001)
# ---------------------------------------------------------------------------
FROM ${RUNTIME_IMAGE} AS runtime

ARG VERSION=1.0.0
LABEL org.opencontainers.image.title="NEBULA Console" \
      org.opencontainers.image.description="Web SSH terminal & ops console (Go + SQLite + embedded SPA)" \
      org.opencontainers.image.version="${VERSION}"

# No apk packages are required: the alpine base ships busybox wget and
# /etc/ssl/certs/ca-certificates.crt. Timezone data is copied from the Go image.
RUN addgroup -g 10001 -S nebula \
    && adduser -u 10001 -S -G nebula -h /data -H -s /sbin/nologin nebula \
    && mkdir -p /data \
    && chown -R 10001:10001 /data \
    && chmod 700 /data

COPY --from=build /out/nebula /usr/local/bin/nebula
COPY --from=build /usr/share/zoneinfo/Asia/Shanghai /usr/share/zoneinfo/Asia/Shanghai
COPY --from=build /usr/share/zoneinfo/UTC /usr/share/zoneinfo/UTC

ENV DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=3000 \
    TZ=Asia/Shanghai

WORKDIR /data
USER 10001:10001
VOLUME ["/data"]
EXPOSE 3000

# /api/health returns 200 {"ok":true,...}; in auth-enabled builds it remains a
# public minimal health endpoint so the probe works without logging in.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:${PORT}/api/health || exit 1

ENTRYPOINT ["/usr/local/bin/nebula"]
