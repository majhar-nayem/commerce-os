# syntax=docker/dockerfile:1
# Build from the repository root, which holds the shared libraries and the generated contracts:
#   docker build -f services/inventory/Dockerfile -t commerceos/inventory .
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY libs/go/outbox libs/go/outbox
COPY contracts/gen/go contracts/gen/go
COPY services/inventory services/inventory
WORKDIR /src/services/inventory
RUN --mount=type=cache,target=/go/pkg/mod \
    CGO_ENABLED=0 GOWORK=off go build -trimpath -ldflags="-s -w" -o /out/inventory ./cmd/inventory

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/inventory /inventory
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/inventory"]
