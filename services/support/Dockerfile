# syntax=docker/dockerfile:1
# Build from the repository root, which holds the workspace, the shared libraries and the generated
# contracts:
#   docker build -f services/support/Dockerfile -t commerceos/support .
FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN npm install --global --no-fund --no-audit pnpm@9.15.9
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY libs/ts libs/ts
COPY contracts/gen/ts contracts/gen/ts
COPY services/support services/support
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm config set store-dir /pnpm-store && pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter "@commerceos/support..." build
# A self-contained copy of the service with its production dependencies only.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm --filter @commerceos/support deploy --prod /out

FROM gcr.io/distroless/nodejs24-debian12:nonroot
WORKDIR /app
COPY --from=build /out /app
USER nonroot:nonroot
# 8080: the API. 8081: inbound mail, for the mail provider alone.
EXPOSE 8080 8081
ENV NODE_ENV=production
CMD ["dist/main.js"]
