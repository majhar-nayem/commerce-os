#!/bin/sh
# Regenerates contracts/gen/go, contracts/gen/ts and contracts/gen/py from the .proto files inside the official Go
# image, so nothing has to be installed locally. CI runs
# `contracts/generate.sh && git diff --exit-code contracts/gen` and fails when the committed
# generated code is stale. TypeScript is emitted as JavaScript plus declarations, so services use it
# without a build step.
set -eu
cd "$(dirname "$0")/.."
docker run --rm -v "$PWD:/src" -w /src/contracts "${GO_IMAGE:-golang:1.27-alpine}" sh -eu -c '
  apk add --no-cache protobuf protobuf-dev nodejs npm >/dev/null
  go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.12
  npm install --global --silent --no-fund --no-audit @bufbuild/protoc-gen-es@2.17.0
  protos=$(find proto -name "*.proto" | sort)
  protoc -I proto -I /usr/include \
    --go_out=gen/go --go_opt=module=github.com/majhar-nayem/commerce-os/contracts/gen/go $protos
  rm -rf gen/ts/commerceos
  protoc -I proto -I /usr/include \
    --es_out=gen/ts --es_opt=target=js+dts,import_extension=js $protos
  rm -rf gen/py/commerceos
  protoc -I proto -I /usr/include --python_out=gen/py --pyi_out=gen/py $protos
  cd gen/go && GOWORK=off go mod tidy
'
