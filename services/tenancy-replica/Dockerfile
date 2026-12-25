# syntax=docker/dockerfile:1
# Build from the repository root, which holds the generated contracts:
#   docker build -f services/tenancy-replica/Dockerfile -t commerceos/tenancy-replica .
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY contracts/gen/go contracts/gen/go
COPY services/tenancy-replica services/tenancy-replica
WORKDIR /src/services/tenancy-replica
RUN --mount=type=cache,target=/go/pkg/mod \
    CGO_ENABLED=0 GOWORK=off go build -trimpath -ldflags="-s -w" -o /out/tenancy-replica ./cmd/tenancy-replica

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/tenancy-replica /tenancy-replica
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/tenancy-replica"]
