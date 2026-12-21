# syntax=docker/dockerfile:1
# Build from the repository root, which holds the shared libraries and the generated contracts:
#   docker build -f services/catalog/Dockerfile -t commerceos/catalog .
# One image, two deployments: CATALOG_MODE=api and CATALOG_MODE=indexer.
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY libs/go/outbox libs/go/outbox
COPY contracts/gen/go contracts/gen/go
COPY services/catalog services/catalog
WORKDIR /src/services/catalog
RUN --mount=type=cache,target=/go/pkg/mod \
    CGO_ENABLED=0 GOWORK=off go build -trimpath -ldflags="-s -w" -o /out/catalog ./cmd/catalog

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/catalog /catalog
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/catalog"]
