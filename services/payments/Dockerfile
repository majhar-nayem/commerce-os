# syntax=docker/dockerfile:1
# Build from the repository root, which holds the shared libraries and the generated contracts:
#   docker build -f services/payments/Dockerfile -t commerceos/payments .
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY libs/go/outbox libs/go/outbox
COPY libs/go/objectstore libs/go/objectstore
COPY contracts/gen/go contracts/gen/go
COPY services/payments services/payments
WORKDIR /src/services/payments
RUN --mount=type=cache,target=/go/pkg/mod \
    CGO_ENABLED=0 GOWORK=off go build -trimpath -ldflags="-s -w" -o /out/payments ./cmd/payments
RUN mkdir -p /out/webhooks

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/payments /payments
# Raw webhook bodies; mount a volume here to keep them.
COPY --from=build --chown=nonroot:nonroot /out/webhooks /var/lib/payments/webhooks
USER nonroot:nonroot
EXPOSE 8080 8081
ENTRYPOINT ["/payments"]
