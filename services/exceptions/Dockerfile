# syntax=docker/dockerfile:1
# Build from the repository root, which holds the workspace, the shared libraries and the generated
# contracts:
#   docker build -f services/exceptions/Dockerfile -t commerceos/exceptions .
FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN npm install --global --no-fund --no-audit pnpm@9.15.9
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY libs/ts libs/ts
COPY contracts/gen/ts contracts/gen/ts
COPY services/exceptions services/exceptions
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm config set store-dir /pnpm-store && pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter @commerceos/money build && pnpm --filter @commerceos/exceptions build
# A self-contained copy of the service with its production dependencies only.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm --filter @commerceos/exceptions deploy --prod /out

FROM gcr.io/distroless/nodejs24-debian12:nonroot
WORKDIR /app
COPY --from=build /out /app
USER nonroot:nonroot
EXPOSE 8080
ENV NODE_ENV=production
CMD ["dist/main.js"]
