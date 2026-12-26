package recon

import (
	"crypto/sha256"
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// Directive is an active manual directive (D4): a human decision applied by every run until revoked.
// Subjects are record ids.
type Directive struct {
	ID       string   `json:"id"`
	Kind     string   `json:"kind"` // force_match | force_unmatch | accept_variance | exclude_record
	Subjects []string `json:"subjects"`
	// Revisions are the subjects' revisions a person decided on, by record id. A tender needs one.
	Revisions map[string]int `json:"revisions,omitempty"`
}

// Open-item states. A settled record is matched but still awaited by its payout's decomposition: it
// is carried forward for that. A matched one is awaited by nothing but belongs to a tender that may still
// change. Neither is matched again unless its tender is reopened.
const (
	StateOpen    = "open"
	StateSettled = "settled"
	StateMatched = "matched"
)

// OpenItem is one carried-forward record (D2).
type OpenItem struct {
	State string `json:"state"`
	// Tender is the tender (its record id) a settled or matched record was matched with, itself included.
	Tender string `json:"tender,omitempty"`
	// PaidOut: its payout is explained and paid, so nothing waits for the record there.
	PaidOut bool `json:"paid_out,omitempty"`
	// Directive is the decision that formed the group, when a person did.
	Directive string `json:"directive,omitempty"`
	// OnTender marks an open transaction on the payment intent of one of the store's tenders. It outlives the
	// tender, so that nothing else explains the money away.
	OnTender bool   `json:"on_tender,omitempty"`
	Record   Record `json:"record"`
}

// Input is everything a run depends on. Equal inputs give equal results (INV-R-7).
type Input struct {
	Fingerprint [32]byte
	AsOf        time.Time
	Rules       RuleSet
	Ceiling     Ceiling
	Base        []OpenItem
	Records     []Record
	Directives  []Directive
}

// Outcomes (reconciliation_items.outcome).
const (
	OutcomeMatched      = "matched"
	OutcomeVariance     = "matched_with_variance"
	OutcomeProposed     = "proposed"
	OutcomeUnmatched    = "unmatched"
	OutcomeDuplicate    = "duplicate"
	OutcomeExcluded     = "excluded"
	ruleKeyPayoutSettle = "builtin_payout_settlement"
)

// Item is the run's verdict on one record.
type Item struct {
	RecordID  string `json:"record_id"`
	Revision  int    `json:"revision"`
	Kind      string `json:"kind"`
	AccountID string `json:"account_id"`
	Outcome   string `json:"outcome"`
	GroupID   string `json:"group_id,omitempty"`
	Amount    int64  `json:"amount_minor"`
	Currency  string `json:"currency"`
	Variance  int64  `json:"variance_minor"`
	AgeDays   int    `json:"age_days"`
	RuleKey   string `json:"rule_key,omitempty"`
	TraceID   string `json:"trace_id,omitempty"`
}

// Group is a match group.
type Group struct {
	ID          string   `json:"id"`
	Cardinality string   `json:"cardinality"`
	Status      string   `json:"status"` // confirmed | proposed
	RuleKey     string   `json:"rule_key,omitempty"`
	DirectiveID string   `json:"directive_id,omitempty"`
	Variance    int64    `json:"variance_minor"`
	Currency    string   `json:"currency"`
	TraceID     string   `json:"trace_id"`
	Members     []Member `json:"members"`
}

// Member is one record of a group.
type Member struct {
	RecordID string `json:"record_id"`
	Revision int    `json:"revision"`
	Kind     string `json:"kind"`
	Role     string `json:"role"` // left | right | payout | bank
	Amount   int64  `json:"amount_minor"`
}

// Trace explains a verdict (DecisionTrace): the rule, the values compared and the best candidates.
type Trace struct {
	ID              string      `json:"id"`
	SubjectRecordID string      `json:"subject_record_id"`
	RuleKey         string      `json:"rule_key,omitempty"`
	Reason          string      `json:"reason"`
	Detail          TraceDetail `json:"detail"`
}

// TraceDetail is the explanation body.
type TraceDetail struct {
	Counterparts []string    `json:"counterparts,omitempty"`
	Variance     int64       `json:"variance_minor,omitempty"`
	Tolerance    int64       `json:"tolerance_minor,omitempty"`
	Candidates   []Candidate `json:"candidates,omitempty"`
	Note         string      `json:"note,omitempty"`
	Tender       *TenderSums `json:"tender,omitempty"`
}

// Candidate is a counterpart a rule considered.
type Candidate struct {
	RecordID     string `json:"record_id"`
	RuleKey      string `json:"rule_key"`
	priority     int
	Variance     int64  `json:"variance_minor"`
	DateGapHours int64  `json:"date_gap_hours"`
	Failed       string `json:"failed,omitempty"` // the first predicate that failed; empty if it passed but lost
}

// Decomposition is a payout waterfall: components plus residual equal the payout exactly (INV-R-2).
type Decomposition struct {
	PayoutID      string      `json:"payout_id"`
	AccountID     string      `json:"account_id"`
	Amount        int64       `json:"payout_amount_minor"`
	Currency      string      `json:"currency"`
	Components    []Component `json:"components"`
	ComponentsSum int64       `json:"components_sum_minor"`
	Residual      int64       `json:"residual_minor"`
	BankLineIDs   []string    `json:"bank_line_ids"`
	Status        string      `json:"status"` // balanced | residual | awaiting_deposit
	MemberCount   int         `json:"member_count"`
}

// Component is one waterfall step.
type Component struct {
	Name   string `json:"component"`
	Amount int64  `json:"amount_minor"`
	Count  int    `json:"record_count"`
}

// Finding is an exception candidate (claim-check payload for the exceptions service). Its
// fingerprint is stable across runs, so the same problem stays one exception (INV-E-1).
type Finding struct {
	Fingerprint string `json:"fingerprint"`
	Kind        string `json:"kind"`
	RecordID    string `json:"record_id"`
	Revision    int    `json:"record_revision"`
	RecordKind  string `json:"record_kind"`
	AccountID   string `json:"account_id"`
	ExternalID  string `json:"external_id"`
	Amount      int64  `json:"amount_minor"`
	Currency    string `json:"currency"`
	AgeDays     int    `json:"age_days"`
	GroupID     string `json:"group_id,omitempty"`
	Reason      string `json:"reason"`
	// Related are the records the subject was compared with, on the same payment intent: what a decision
	// about it may name. The oldest maxRelated of them.
	Related []RelatedRecord `json:"related,omitempty"`
}

// RelatedRecord is a record a finding refers to besides its subject.
type RelatedRecord struct {
	RecordID   string `json:"record_id"`
	Revision   int    `json:"record_revision"`
	RecordKind string `json:"record_kind"`
	AccountID  string `json:"account_id"`
	ExternalID string `json:"external_id"`
}

// Unapplied is a directive the run could not apply, with why.
type Unapplied struct {
	DirectiveID string `json:"directive_id"`
	Reason      string `json:"reason"`
}

// Counts summarise a run's items.
type Counts struct {
	Items, Matched, Variance, Proposed, Unmatched, Duplicate, Excluded int
}

// Result is a run's output. Every slice is in a total order.
type Result struct {
	EngineVersion  string          `json:"engine_version"`
	Items          []Item          `json:"items"`
	Groups         []Group         `json:"groups"`
	Traces         []Trace         `json:"traces"`
	Decompositions []Decomposition `json:"decompositions"`
	Findings       []Finding       `json:"findings"`
	Unapplied      []Unapplied     `json:"unapplied_directives"`
	OpenItems      []OpenItem      `json:"-"`
	Counts         Counts          `json:"-"`
	facts          *facts
}

// Hashes of a result: the whole result, the open items it carries forward, its findings and its facts.
type Hashes struct {
	Result, OpenItems, Findings, Facts [32]byte
}

// Hash computes the result's hashes over canonical JSON (struct fields in declaration order, slices
// already sorted), so equal results always hash equally.
func (r *Result) Hash() (Hashes, error) {
	var h Hashes
	b, err := json.Marshal(r)
	if err != nil {
		return h, err
	}
	h.Result = sha256.Sum256(b)
	if h.OpenItems, err = ndjsonHash(r.OpenItems); err != nil {
		return h, err
	}
	if h.Findings, err = ndjsonHash(r.Findings); err != nil {
		return h, err
	}
	sum := sha256.New()
	err = r.WriteFacts(sum)
	h.Facts = [32]byte(sum.Sum(nil))
	return h, err
}

func ndjsonHash[T any](rows []T) ([32]byte, error) {
	sum := sha256.New()
	enc := json.NewEncoder(sum)
	for _, row := range rows {
		if err := enc.Encode(row); err != nil {
			return [32]byte{}, err
		}
	}
	return [32]byte(sum.Sum(nil)), nil
}

// idSpace namespaces derived ids.
var idSpace = uuid.MustParse("6f5c2a1e-9d0b-4c3e-8a7f-2b1d0e9c8a7f")

// deriveID is a run-scoped, content-derived UUID: the same run always produces the same ids.
func deriveID(fp [32]byte, parts ...string) string {
	b := append([]byte{}, fp[:]...)
	for _, p := range parts {
		b = append(b, 0)
		b = append(b, p...)
	}
	return uuid.NewSHA1(idSpace, b).String()
}

// FindingFingerprint is a finding's stable identity: its kind and the subject's natural key.
func FindingFingerprint(kind string, r *Record) string {
	sum := sha256.Sum256([]byte(kind + "\x00" + r.naturalKey()))
	return hexString(sum[:])
}

func hexString(b []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, len(b)*2)
	for i, c := range b {
		out[i*2], out[i*2+1] = digits[c>>4], digits[c&15]
	}
	return string(out)
}
