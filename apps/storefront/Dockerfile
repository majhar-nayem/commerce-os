# syntax=docker/dockerfile:1
# Build from the repository root, which holds the workspace and the shared money library:
#   docker build -f apps/storefront/Dockerfile -t commerceos/storefront .
FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN npm install --global --no-fund --no-audit pnpm@9.15.9
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY libs/ts/money libs/ts/money
COPY apps/storefront apps/storefront
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm config set store-dir /pnpm-store && pnpm install --frozen-lockfile --ignore-scripts --filter "@commerceos/storefront..."
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter "@commerceos/storefront..." build
RUN cp -R apps/storefront/.next/static apps/storefront/.next/standalone/apps/storefront/.next/static

FROM gcr.io/distroless/nodejs24-debian12:nonroot
WORKDIR /app
COPY --from=build /src/apps/storefront/.next/standalone /app
USER nonroot:nonroot
EXPOSE 8080
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=8080 HOSTNAME=0.0.0.0
CMD ["apps/storefront/server.js"]
