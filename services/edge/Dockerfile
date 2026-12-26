# syntax=docker/dockerfile:1
# Build from the repository root, which holds the workspace, the shared libraries and the generated
# contracts. The image also carries the console (apps/console), built here and served from /:
#   docker build -f services/edge/Dockerfile -t commerceos/edge .
FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN npm install --global --no-fund --no-audit pnpm@9.15.9
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY libs/ts libs/ts
COPY contracts/gen/ts contracts/gen/ts
COPY services/edge services/edge
COPY apps/console apps/console
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm config set store-dir /pnpm-store && pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter "@commerceos/edge..." --filter "@commerceos/console..." build
# A self-contained copy of the service with its production dependencies only.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm --filter @commerceos/edge deploy --prod /out

FROM gcr.io/distroless/nodejs24-debian12:nonroot
WORKDIR /app
COPY --from=build /out /app
COPY --from=build /src/apps/console/dist /app/console
USER nonroot:nonroot
EXPOSE 8080
ENV NODE_ENV=production EDGE_STATIC_DIR=/app/console
CMD ["dist/main.js"]
