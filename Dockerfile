# syntax=docker/dockerfile:1

# The base is named by digest, with the tag beside it for the reader: a tag is
# moved to a new image every few days, and a build that follows it is a build
# nobody reviewed. Dependabot proposes the new digest; merging it is the review.
# The same digest is written twice below; keep the two lines identical.

# ---------------------------------------------------------------- build
#
# Built on the machine doing the building, whatever the image is for. The
# build is TypeScript and Vite — pure JavaScript in, JavaScript out — and the
# runtime dependencies have no native code, so the output is the same for
# every architecture. Running the build under emulation for arm64 instead
# took several minutes and produced identical files.
FROM --platform=$BUILDPLATFORM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS build
WORKDIR /app

# Dependencies first, so an edit to the source does not reinstall them.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY web ./web
COPY server ./server
RUN npm run build

# Drop to what is needed to run, in place, so the layer below copies one tree.
RUN npm prune --omit=dev

# ---------------------------------------------------------------- runtime
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app

# tzdata, so notification timestamps are in the household's own time.
# su-exec, so the entrypoint can drop from root to the console's user.
#
# npm, npx, corepack and yarn go: the console is `node dist/server/index.js`
# and installs nothing at run time, so a package manager here is only a tool
# for whoever gets a shell in the container.
RUN apk add --no-cache tzdata su-exec \
 && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# index.ts reads package.json at startup for the version it reports and
# compares against the published releases.
COPY package.json ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint

# Everything the console knows about itself lives under one mounted volume,
# because a container that keeps its accounts and forgets its API keys is
# worse than one that keeps neither. RELEASE_CHANNEL tells the console it is
# running from an image, so it points at the image for updates rather than
# trying to rebuild itself in place.
ENV DATA_DIR=/data \
    PORT=8080 \
    NODE_ENV=production \
    RELEASE_CHANNEL=container

# /data is the console's; /app is not. The code stays root-owned and is only
# read by the user the console runs as, so a bug that lets the process write
# files cannot rewrite the program. (It used to be chowned to that user.)
RUN mkdir -p /data && chown node:node /data && chmod -R a+rX,go-w /app

VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/session').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# No USER line: the entrypoint drops privileges itself, after making /data
# writable. A bind mount takes its ownership from the host, and only root can
# fix that — see docker-entrypoint.sh. The console itself never runs as root,
# and with `--user 1000:1000` the entrypoint has nothing to do and skips it.
ENTRYPOINT ["docker-entrypoint"]
CMD ["node", "dist/server/index.js"]
