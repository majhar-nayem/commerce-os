# syntax=docker/dockerfile:1
# Build from the repository root, which holds the shared libraries and the generated contracts:
#   docker build -f services/fulfilment/Dockerfile -t commerceos/fulfilment .
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY libs/go/outbox libs/go/outbox
COPY libs/go/objectstore libs/go/objectstore
COPY contracts/gen/go contracts/gen/go
COPY services/fulfilment services/fulfilment
WORKDIR /src/services/fulfilment
RUN --mount=type=cache,target=/go/pkg/mod \
    CGO_ENABLED=0 GOWORK=off go build -trimpath -ldflags="-s -w" -o /out/fulfilment ./cmd/fulfilment
RUN mkdir -p /out/objects

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/fulfilment /fulfilment
# Labels and webhook bodies, sealed; mount a volume here to keep them.
COPY --from=build --chown=nonroot:nonroot /out/objects /var/lib/fulfilment/objects
USER nonroot:nonroot
EXPOSE 8080 8081
ENTRYPOINT ["/fulfilment"]
