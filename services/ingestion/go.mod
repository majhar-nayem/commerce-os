module github.com/majhar-nayem/commerce-os/services/ingestion

go 1.27

require (
	github.com/google/uuid v1.6.0
	github.com/jackc/pgx/v5 v5.13.0
	github.com/majhar-nayem/commerce-os/contracts/gen/go v0.0.0
	github.com/majhar-nayem/commerce-os/libs/go/objectstore v0.0.0
	github.com/majhar-nayem/commerce-os/libs/go/outbox v0.0.0
	github.com/majhar-nayem/commerce-os/libs/go/records v0.0.0
	github.com/twmb/franz-go v1.22.4
	google.golang.org/protobuf v1.36.12
)

require (
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.3 // indirect
	github.com/klauspost/compress v1.20.5 // indirect
	github.com/majhar-nayem/commerce-os/libs/go/money v0.0.0 // indirect
	github.com/pierrec/lz4/v4 v4.1.34 // indirect
	github.com/twmb/franz-go/pkg/kmsg v1.15.2 // indirect
	golang.org/x/sync v0.22.0 // indirect
	golang.org/x/text v0.41.0 // indirect
)

// The monorepo builds every module from source; go.work wires them for local builds and these
// replaces do the same for the service's own Docker build.
replace (
	github.com/majhar-nayem/commerce-os/contracts/gen/go => ../../contracts/gen/go
	github.com/majhar-nayem/commerce-os/libs/go/money => ../../libs/go/money
	github.com/majhar-nayem/commerce-os/libs/go/objectstore => ../../libs/go/objectstore
	github.com/majhar-nayem/commerce-os/libs/go/outbox => ../../libs/go/outbox
	github.com/majhar-nayem/commerce-os/libs/go/records => ../../libs/go/records
)
