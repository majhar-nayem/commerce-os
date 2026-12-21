module github.com/majhar-nayem/commerce-os/libs/go/recon

go 1.27

require (
	github.com/google/uuid v1.6.0
	github.com/majhar-nayem/commerce-os/libs/go/money v0.0.0
	github.com/majhar-nayem/commerce-os/libs/go/records v0.0.0
)

replace (
	github.com/majhar-nayem/commerce-os/libs/go/money => ../money
	github.com/majhar-nayem/commerce-os/libs/go/records => ../records
)
