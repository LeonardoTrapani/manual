# Manual's server for a VPS (alchemy.run.ts) and for the local smoke test (pnpm docker:smoke).
# .dockerignore admits only the files copied below: no config, data, credential or Alchemy state
# can enter the image.

FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS base

FROM base AS dependencies
RUN npm install --global pnpm@12.23.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# --ignore-scripts: `prepare` sets up git hooks with a dev dependency, and no runtime dependency
# needs an install script (resvg ships prebuilt binaries).
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM base
# Section rendering needs a monospace font: src/render/resvg.ts loads DejaVu Sans Mono, regular and
# bold, from this directory, so a package that moves them fails the build. /data exists and belongs to uid 1000 so that an empty
# volume mounted there starts with the same owner and mode.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/* \
  && test -f /usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf \
  && test -f /usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf \
  && install --directory --owner=node --group=node --mode=0700 /data
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY bin ./bin
COPY skills ./skills
COPY src ./src
# Serif documents use the fonts in src and, for code, the npm package: src/render/fontFiles.ts.
RUN test -f src/render/fonts/source-serif-4/SourceSerif4-Regular.ttf \
  && test -f src/render/fonts/source-serif-4/SourceSerif4-Bold.ttf \
  && test -f src/render/fonts/source-serif-4/LICENSE.md \
  && test -f node_modules/dejavu-fonts-ttf/ttf/DejaVuSansMono.ttf \
  && test -f node_modules/dejavu-fonts-ttf/ttf/DejaVuSansMono-Bold.ttf
ENV NODE_ENV=production MANUAL_CONFIG=/config/config.json
USER node
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/v1/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "bin/manual.js", "serve-container"]
