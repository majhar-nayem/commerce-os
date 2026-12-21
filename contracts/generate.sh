#!/bin/sh
# Regenerates contracts/gen/go from the .proto files inside the official Go image, so nothing has to
# be installed locally. CI runs `contracts/generate.sh && git diff --exit-code contracts/gen` and
# fails when the committed generated code is stale.
set -eu
cd "$(dirname "$0")/.."
docker run --rm -v "$PWD:/src" -w /src/contracts "${GO_IMAGE:-golang:1.27-alpine}" sh -eu -c '
  apk add --no-cache protobuf protobuf-dev >/dev/null
  go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.12
  protoc -I proto -I /usr/include \
    --go_out=gen/go --go_opt=module=github.com/majhar-nayem/commerce-os/contracts/gen/go \
    $(find proto -name "*.proto" | sort)
  cd gen/go && GOWORK=off go mod tidy
'
