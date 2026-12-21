# syntax=docker/dockerfile:1
# Build from the repository root, which holds the shared libraries and the generated contracts:
#   docker build -f services/ingestion/Dockerfile -t commerceos/ingestion .
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY libs/go/money libs/go/money
COPY libs/go/objectstore libs/go/objectstore
COPY libs/go/outbox libs/go/outbox
COPY libs/go/records libs/go/records
COPY contracts/gen/go contracts/gen/go
COPY services/ingestion services/ingestion
WORKDIR /src/services/ingestion
RUN --mount=type=cache,target=/go/pkg/mod \
    CGO_ENABLED=0 GOWORK=off go build -trimpath -ldflags="-s -w" -o /out/ingestion ./cmd/ingestion

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/ingestion /ingestion
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/ingestion"]
