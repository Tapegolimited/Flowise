FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base
RUN apk add --no-cache 'busybox>=1.38.0-r13' 'busybox-binsh>=1.38.0-r13' 'ssl_client>=1.38.0-r13' \
        libc6-compat libgomp cairo pango chromium curl && \
    npm install --ignore-scripts -g pnpm@10.34.10
ENV PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser
ENV TURBO_TELEMETRY_DISABLED=1 HUSKY=0 CYPRESS_INSTALL_BINARY=0
WORKDIR /usr/src/flowise
RUN chown node:node .
USER node

FROM base AS build
USER root
RUN apk add --no-cache python3 build-base cairo-dev pango-dev
USER node
ENV NODE_OPTIONS=--max-old-space-size=8192
COPY --chown=node:node . .
RUN pnpm install --frozen-lockfile && pnpm build:docker

# Resolve the locked server graph from the build store. Keep only compiled UI assets.
# Use a fresh directory to avoid retaining the development graph or pnpm store hardlinks.
RUN mkdir runtime && cp package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc LICENSE.md runtime/ && \
    for pkg in packages/*; do mkdir -p "runtime/$pkg"; cp "$pkg/package.json" "runtime/$pkg/"; done && \
    cp -R patches runtime/ && \
    cp -R packages/server/bin runtime/packages/server/
WORKDIR /usr/src/flowise/runtime
RUN pnpm --filter . --filter ./packages/server --filter ./packages/components --filter ./packages/api-documentation \
        install --frozen-lockfile --prod --offline --ignore-scripts && \
    for pkg in packages/components/node_modules/faiss-node packages/server/node_modules/sqlite3; do \
        cp -R "../$pkg/build" "$pkg/"; \
    done && \
    cp -R ../packages/components/dist ../packages/components/models.json packages/components/ && \
    cp -R ../packages/server/dist ../packages/server/marketplaces packages/server/ && \
    cp -R ../packages/ui/build packages/ui/ && \
    cp ../packages/ui/dist/editor-embed.json packages/ui/editor-embed.json && \
    cp -R ../packages/api-documentation/dist packages/api-documentation/

FROM alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS runtime
# Only the Node executable is needed from the toolchain. Launch the existing CLI directly.
RUN apk add --no-cache 'busybox>=1.38.0-r13' 'busybox-binsh>=1.38.0-r13' 'ssl_client>=1.38.0-r13' \
        libstdc++ libc6-compat libgomp cairo pango chromium curl && fc-cache -f && \
    addgroup -g 1000 node && adduser -u 1000 -G node -D node
COPY --from=base /usr/local/bin/node /usr/local/bin/node
ENV PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser
WORKDIR /usr/src/flowise
USER node
COPY --from=build --chown=node:node /usr/src/flowise/runtime/ ./
RUN node -e "require('./packages/components/node_modules/faiss-node'); require('./packages/server/node_modules/sqlite3')" && \
    ! command -v npm && ! command -v pnpm && \
    test -s packages/components/dist/src/pdfWorker.mjs && test -s packages/ui/build/index.html
EXPOSE 3000
CMD ["node", "packages/server/bin/run", "start"]
