// Package records is the canonical-record toolkit shared by the ingestion service and the cos CLI:
// CSV profiles (subpackage profile) and the parser that turns a CSV stream into canonical records
// (subpackage parse). Both run the same code, so a file reconciled offline and the same file
// imported into a server produce identical records and content hashes (WF-17).
package records
