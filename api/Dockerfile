# ---- build ----
FROM node:22-alpine AS build
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY api/package.json api/
# --legacy-peer-deps : contourne un crash d'arborist npm 10.9.x (edgesOut null
# dans #loadPeerSet, ex. @edge-runtime/vm@*) sur `npm install` à froid. Les
# versions restent pinnées par package.json + `overrides` racine ; on relâche
# seulement la strictness peer-deps de npm 7+.
RUN npm install --legacy-peer-deps
COPY packages/shared packages/shared
COPY api api
RUN npm run build -w @vaks-pm/shared \
 && npm run prisma:generate -w @vaks-pm/api \
 && npm run build -w @vaks-pm/api
# Gate de test STRUCTUREL : le build de l'image ÉCHOUE si la suite api est rouge.
# Tourne ici (stage build) car devDeps + specs + client Prisma généré + dist shared
# y sont déjà présents. vitest 4 / vite 8 requis (l'alias `@db` ne résout pas sous
# vite 7 en contexte api-only — cf. mémoire project_test_harness_state). Désactivable
# ponctuellement via --build-arg SKIP_TESTS=1 (hotfix cassé-mais-urgent uniquement).
ARG SKIP_TESTS=0
RUN if [ "$SKIP_TESTS" = "1" ]; then echo "⚠️  TESTS SKIPPED (SKIP_TESTS=1)"; else npm test -w @vaks-pm/api; fi

# ---- runtime ----
FROM node:22-alpine
# Correctifs OS + retrait de npm/yarn : npm (et ses deps embarquées : undici via
# node-gyp, glob, minimatch…) traînait des CVE sans servir au runtime. Le
# démarrage (`npx prisma db push`) et les scripts d'ops passent par un shim
# `npx` minimal qui n'exécute QUE des binaires locaux de node_modules/.bin
# (jamais de téléchargement depuis le registre).
RUN apk upgrade --no-cache && apk add --no-cache openssl \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
 && printf '%s\n' '#!/bin/sh' \
      '# npx shim: run a local node_modules/.bin binary only (npm removed from image).' \
      'bin="$1"; [ -n "$bin" ] || { echo "npx shim: missing command" >&2; exit 2; }; shift' \
      'for d in ./node_modules/.bin /app/api/node_modules/.bin /app/node_modules/.bin; do' \
      '  [ -x "$d/$bin" ] && exec "$d/$bin" "$@"' \
      'done' \
      'echo "npx shim: $bin not found in node_modules/.bin (npm is not installed in this image)" >&2; exit 127' \
      > /usr/local/bin/npx && chmod 755 /usr/local/bin/npx
WORKDIR /app
ENV NODE_ENV=production
# Version de PUSH (convention yyyy-mm-dd-nbpushtoday) injectée au build et
# exposée par GET /admin/diagnostics (carte Application). `dev` si non fournie.
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/packages/shared/dist /app/packages/shared/dist
COPY --from=build /app/packages/shared/package.json /app/packages/shared/package.json
COPY --from=build /app/api/dist /app/api/dist
COPY --from=build /app/api/static /app/api/static
COPY --from=build /app/api/package.json /app/api/package.json
COPY --from=build /app/api/prisma /app/api/prisma
# Prisma 7 : config CLI requise par `prisma db push` au démarrage.
COPY --from=build /app/api/prisma.config.ts /app/api/prisma.config.ts
WORKDIR /app/api
EXPOSE 3000
CMD ["node", "dist/main.js"]
