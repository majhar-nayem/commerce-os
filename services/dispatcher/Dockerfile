# syntax=docker/dockerfile:1
# Build from the repository root, which holds the shared libraries and the generated contracts:
#   docker build -f services/dispatcher/Dockerfile -t commerceos/dispatcher .
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY libs/go/money libs/go/money
COPY libs/go/outbox libs/go/outbox
COPY contracts/gen/go contracts/gen/go
COPY services/dispatcher services/dispatcher
WORKDIR /src/services/dispatcher
RUN --mount=type=cache,target=/go/pkg/mod \
    CGO_ENABLED=0 GOWORK=off go build -trimpath -ldflags="-s -w" -o /out/dispatcher ./cmd/dispatcher

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/dispatcher /dispatcher
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/dispatcher"]
