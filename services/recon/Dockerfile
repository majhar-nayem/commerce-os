# syntax=docker/dockerfile:1
# Build from the repository root, which holds the shared libraries and the generated contracts:
#   docker build -f services/recon/Dockerfile -t commerceos/recon .
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY libs/go/money libs/go/money
COPY libs/go/objectstore libs/go/objectstore
COPY libs/go/outbox libs/go/outbox
COPY libs/go/recon libs/go/recon
COPY libs/go/records libs/go/records
COPY contracts/gen/go contracts/gen/go
COPY services/recon services/recon
WORKDIR /src/services/recon
RUN --mount=type=cache,target=/go/pkg/mod \
    CGO_ENABLED=0 GOWORK=off go build -trimpath -ldflags="-s -w" -o /out/recon ./cmd/recon

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/recon /recon
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/recon"]
