package parse

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/majhar-nayem/commerce-os/libs/go/money"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/profile"
)

// Options configure one parse.
type Options struct {
	Profile *profile.Definition
	// AccountID is the provider, order-source or bank account the file belongs to. It is part of
	// every natural key and of synthetic identities (M8.1, M8.3).
	AccountID string
	// AccountCurrency, when the account has one, is the only currency its rows may carry.
	AccountCurrency string
	// HashKey keys every hash of raw content: the customer reference (raw PII is never stored) and
	// the raw-row hash of a row error. The caller derives it per tenant, so equal values hash
	// differently in different tenants.
	HashKey []byte
}

// FileError fails the whole import before any row is read (WF-06: wrong profile, unreadable file).
type FileError struct {
	Code       string
	Detail     string
	Missing    []string // headers the profile needs that the file lacks
	Unexpected []string // headers in the file that the profile does not read
}

func (e *FileError) Error() string { return "parse: " + e.Code + ": " + e.Detail }

// Summary counts the rows of a parse. Rows = Records + Errors (INV-I-3 before the registry splits
// records into created, unchanged and revised).
type Summary struct {
	Rows, Records, Errors int
	Header                []string
}

// Read streams the file and calls onRecord or onError for every data row, in file order. Memory
// stays flat in file size except for the per-file duplicate-key set. Row numbers count data rows
// from 1; the header is row 0.
func Read(r io.Reader, o Options, onRecord func(*Record) error, onError func(RowError) error) (Summary, error) {
	p := o.Profile
	if len(o.HashKey) == 0 {
		return Summary{}, &FileError{Code: "hash_key_missing", Detail: "no hashing key is configured"}
	}
	br := bufio.NewReaderSize(&lineLimiter{r: r, max: MaxLineBytes, delim: p.Delimiter[0], fieldStart: true}, 1<<16)
	if bom, _ := br.Peek(3); bytes.Equal(bom, []byte{0xEF, 0xBB, 0xBF}) {
		_, _ = br.Discard(3)
	}
	cr := csv.NewReader(br)
	cr.Comma = rune(p.Delimiter[0])
	cr.ReuseRecord = true

	header, err := cr.Read()
	if errors.Is(err, io.EOF) {
		return Summary{}, &FileError{Code: "empty_file", Detail: "the file has no header row"}
	}
	if err := sourceErr(err); err != nil {
		return Summary{}, err
	}
	if errors.Is(err, errLineTooLong) {
		return Summary{}, &FileError{Code: "line_too_long", Detail: fmt.Sprintf("a record is longer than %d bytes", MaxLineBytes)}
	}
	if err != nil {
		return Summary{}, &FileError{Code: "unreadable_file", Detail: err.Error()}
	}
	header = slices.Clone(header)
	index := make(map[string]int, len(header))
	for i, h := range header {
		if _, dup := index[h]; dup {
			return Summary{}, &FileError{Code: "duplicate_header", Detail: fmt.Sprintf("header %q appears twice", h)}
		}
		index[h] = i
	}
	var missing, unexpected []string
	needed := p.Headers()
	for _, h := range needed {
		if _, ok := index[h]; !ok {
			missing = append(missing, h)
		}
	}
	for _, h := range header {
		if !slices.Contains(needed, h) {
			unexpected = append(unexpected, h)
		}
	}
	if len(missing) > 0 {
		return Summary{}, &FileError{Code: "header_mismatch", Detail: "the file lacks headers the profile reads",
			Missing: missing, Unexpected: unexpected}
	}

	rp := rowParser{o: o, p: p, index: index, seen: map[string]int{}, synthetic: map[[32]byte]int{}}
	s := Summary{Header: header}
	for row := 1; ; row++ {
		fields, err := cr.Read()
		if errors.Is(err, io.EOF) {
			return s, nil
		}
		if err := sourceErr(err); err != nil { // the source failed (I/O, size cap): not the file's fault
			return s, err
		}
		if errors.Is(err, errLineTooLong) {
			return s, &FileError{Code: "line_too_long", Detail: fmt.Sprintf("a record is longer than %d bytes", MaxLineBytes)}
		}
		s.Rows++
		if s.Rows > MaxRows {
			return s, &FileError{Code: "too_many_rows", Detail: fmt.Sprintf("a file has at most %d rows; split it by date range", MaxRows)}
		}
		var perr *csv.ParseError
		if err != nil && !errors.As(err, &perr) {
			return s, &FileError{Code: "unreadable_file", Detail: err.Error()}
		}
		raw := hashFields(o.HashKey, fields)
		var rec *Record
		var fail *rowFail
		switch {
		case err != nil && errors.Is(err, csv.ErrFieldCount):
			fail = &rowFail{code: "field_count", detail: map[string]string{"fields": strconv.Itoa(len(fields)), "expected": strconv.Itoa(len(header))}}
		case err != nil:
			fail = &rowFail{code: "malformed_row", detail: map[string]string{"line": strconv.Itoa(perr.Line), "error": perr.Err.Error()}}
		default:
			rec, fail = rp.parse(row, fields)
		}
		if fail != nil {
			s.Errors++
			if err := onError(RowError{Row: row, ReasonCode: fail.code, Column: fail.column, RawRowHash: raw, Detail: fail.detail}); err != nil {
				return s, err
			}
			continue
		}
		rec.Row = row
		if err := rec.hash(); err != nil { // a value JSON cannot encode; parse checks should prevent it
			s.Errors++
			if err := onError(RowError{Row: row, ReasonCode: "unencodable_row", RawRowHash: raw}); err != nil {
				return s, err
			}
			continue
		}
		s.Records++
		if err := onRecord(rec); err != nil {
			return s, err
		}
	}
}

// Limits that bound the memory and work one file can cause.
const (
	MaxLineBytes = 1 << 20
	MaxRows      = 5_000_000
	maxEcho      = 128 // bytes of a bad value echoed back in a row error
)

var errLineTooLong = errors.New("parse: line too long")

// lineLimiter fails the read once a record exceeds max bytes, so one giant field or an unterminated
// quote cannot hold the whole upload in memory. It follows quoting the way encoding/csv does
// (strict mode): a quote opens a quoted field only at the start of a field, and inside one a quote
// either closes it or, doubled, stands for itself. A newline ends the record only outside quotes.
// A stray quote mid-field ("ab\"c") is csv's bare-quote row error and does not change the state.
// Errors from the source itself are wrapped, so Read can tell a broken reader from a broken file.
type lineLimiter struct {
	r          io.Reader
	n, max     int
	delim      byte
	inQuotes   bool // inside a quoted field
	justClosed bool // the previous byte closed a quoted field (a second quote reopens it: "")
	fieldStart bool // the next byte starts a field
}

func (l *lineLimiter) Read(p []byte) (int, error) {
	k, err := l.r.Read(p)
	for _, b := range p[:k] {
		if l.n++; l.n > l.max {
			return 0, errLineTooLong
		}
		switch {
		case l.inQuotes:
			if b == '"' {
				l.inQuotes, l.justClosed = false, true
			}
			continue
		case b == '"' && (l.fieldStart || l.justClosed):
			l.inQuotes = true
		case b == '\n':
			l.n = 0
			l.fieldStart = true
			l.justClosed = false
			continue
		case b == l.delim:
			l.fieldStart, l.justClosed = true, false
			continue
		}
		l.fieldStart, l.justClosed = false, false
	}
	if err != nil && err != io.EOF {
		err = &sourceError{err}
	}
	return k, err
}

// sourceError is a failure of the reader the file comes from (a dropped connection, a size cap, a
// storage error). It is returned as is, never as a FileError: retrying may succeed.
type sourceError struct{ err error }

func (e *sourceError) Error() string { return e.err.Error() }
func (e *sourceError) Unwrap() error { return e.err }

func sourceErr(err error) error {
	var se *sourceError
	if errors.As(err, &se) {
		return se.err
	}
	return nil
}

// clip shortens an echoed value to maxEcho bytes on a rune boundary.
func clip(v string) string {
	if containsPAN(v) { // never echo what may be card data into import_errors
		return "[redacted: possible card number]"
	}
	if len(v) <= maxEcho {
		return v
	}
	cut := maxEcho
	for cut > 0 && !utf8.RuneStart(v[cut]) {
		cut--
	}
	return v[:cut] + "…"
}

// hashFields is the keyed hash of a raw row: an unkeyed hash of a row with a predictable shape
// would let anyone with database access confirm a guessed customer reference.
func hashFields(key []byte, fields []string) [32]byte {
	h := hmac.New(sha256.New, key)
	for i, f := range fields {
		if i > 0 {
			h.Write([]byte{0x1f}) // unit separator: cannot be confused with field content boundaries
		}
		h.Write([]byte(f))
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

type rowFail struct {
	code, column string
	detail       map[string]string
}

type rowParser struct {
	o         Options
	p         *profile.Definition
	index     map[string]int
	fields    []string
	seen      map[string]int   // external_id -> first row, for duplicates within the file
	synthetic map[[32]byte]int // synthetic base key -> occurrences so far (M8.3)
}

// get returns the trimmed cell of a canonical field, and whether the profile maps it.
func (rp *rowParser) get(field string) (string, bool) {
	h, ok := rp.p.Columns[field]
	if !ok {
		return "", false
	}
	return strings.TrimSpace(rp.fields[rp.index[h]]), true
}

func (rp *rowParser) header(field string) string { return rp.p.Columns[field] }

func (rp *rowParser) required(field string) (string, *rowFail) {
	v, _ := rp.get(field)
	if v == "" {
		return "", &rowFail{code: "missing_value", column: rp.header(field)}
	}
	return v, nil
}

func (rp *rowParser) optional(field string) *string {
	if v, ok := rp.get(field); ok && v != "" {
		return &v
	}
	return nil
}

func (rp *rowParser) currency() (string, *rowFail) {
	c := rp.p.Currency.Fixed
	column := ""
	if c == "" {
		column = rp.p.Currency.Column
		c = strings.TrimSpace(rp.fields[rp.index[column]])
	}
	if _, err := money.Exponent(money.Code(c)); err != nil {
		return "", &rowFail{code: "unknown_currency", column: column, detail: map[string]string{"value": clip(c)}}
	}
	if rp.o.AccountCurrency != "" && c != rp.o.AccountCurrency {
		return "", &rowFail{code: "currency_mismatch", column: column,
			detail: map[string]string{"value": c, "account_currency": rp.o.AccountCurrency}}
	}
	return c, nil
}

func (rp *rowParser) parseMoney(field, value, currency, column string) (int64, *rowFail) {
	a, err := money.Parse(value, money.Code(currency), money.ParseOptions{
		DecimalMark:     rp.p.DecimalMark[0],
		ExcessPrecision: money.ExcessPrecision(rp.p.ExcessPrecision),
	})
	if err != nil {
		var me *money.Error
		code := "invalid_decimal"
		if errors.As(err, &me) {
			code = me.Code
		}
		return 0, &rowFail{code: code, column: column, detail: map[string]string{"value": clip(value)}}
	}
	if rp.p.Negated(field) {
		n, err := a.Neg()
		if err != nil {
			return 0, &rowFail{code: "overflow", column: column}
		}
		return n.Minor, nil
	}
	return a.Minor, nil
}

// amount reads the signed amount, from one column or from a debit/credit pair (M3.3).
func (rp *rowParser) amount(currency string) (int64, *rowFail) {
	dc := rp.p.DebitCredit
	if dc == nil {
		v, fail := rp.required("amount")
		if fail != nil {
			return 0, fail
		}
		return rp.parseMoney("amount", v, currency, rp.header("amount"))
	}
	debit := strings.TrimSpace(rp.fields[rp.index[dc.Debit]])
	credit := strings.TrimSpace(rp.fields[rp.index[dc.Credit]])
	if (debit == "") == (credit == "") {
		return 0, &rowFail{code: "ambiguous_debit_credit", column: dc.Debit + "/" + dc.Credit}
	}
	value, column, sign := credit, dc.Credit, int64(1)
	if debit != "" {
		value, column, sign = debit, dc.Debit, -1
	}
	v, fail := rp.parseMoney("amount", value, currency, column)
	if fail != nil {
		return 0, fail
	}
	if v < 0 {
		return 0, &rowFail{code: "invalid_sign", column: column, detail: map[string]string{"value": clip(value)}}
	}
	return sign * v, nil // |v| <= MaxInt64, so the negation cannot overflow
}

func (rp *rowParser) datetime(field string) (time.Time, *rowFail) {
	v, fail := rp.required(field)
	if fail != nil {
		return time.Time{}, fail
	}
	var t time.Time
	var err error
	switch layout := rp.p.DatetimeLayout(); layout {
	case "": // unix seconds
		var sec int64
		if sec, err = strconv.ParseInt(v, 10, 64); err == nil {
			t = time.Unix(sec, 0)
		}
	case time.RFC3339Nano:
		t, err = time.Parse(layout, v)
	default:
		t, err = time.ParseInLocation(layout, v, rp.p.Location())
	}
	if err != nil {
		return time.Time{}, &rowFail{code: "invalid_datetime", column: rp.header(field), detail: map[string]string{"value": clip(v)}}
	}
	if y := t.UTC().Year(); y < minYear || y > maxYear {
		return time.Time{}, &rowFail{code: "invalid_datetime", column: rp.header(field),
			detail: map[string]string{"value": clip(v), "reason": "year out of range"}}
	}
	return t.UTC(), nil
}

// Dates outside these years are data errors, never records.
const minYear, maxYear = 1900, 9999

func (rp *rowParser) date(field string, required bool) (*Date, *rowFail) {
	v, _ := rp.get(field)
	if v == "" {
		if required {
			return nil, &rowFail{code: "missing_value", column: rp.header(field)}
		}
		return nil, nil
	}
	t, err := time.ParseInLocation(rp.p.DateLayout(), v, time.UTC)
	if err != nil {
		return nil, &rowFail{code: "invalid_date", column: rp.header(field), detail: map[string]string{"value": clip(v)}}
	}
	if y := t.Year(); y < minYear || y > maxYear {
		return nil, &rowFail{code: "invalid_date", column: rp.header(field),
			detail: map[string]string{"value": clip(v), "reason": "year out of range"}}
	}
	return &Date{t}, nil
}

func (rp *rowParser) parse(row int, fields []string) (*Record, *rowFail) {
	rp.fields = fields
	cur, fail := rp.currency()
	if fail != nil {
		return nil, fail
	}
	rec := &Record{Currency: cur, Identity: "provider"}
	switch rp.p.SourceKind {
	case profile.Orders:
		rec.Kind, fail = KindOrder, rp.order(rec)
	case profile.ProviderTransactions:
		rec.Kind, fail = KindProviderTransaction, rp.transaction(rec)
	case profile.Payouts:
		rec.Kind, fail = KindPayout, rp.payout(rec)
	case profile.BankStatement:
		rec.Kind, fail = KindBankStatementLine, rp.bankLine(rec)
	}
	if fail != nil {
		return nil, fail
	}
	if fail := rp.cardData(rec); fail != nil {
		return nil, fail
	}
	if first, dup := rp.seen[rec.ExternalID]; dup {
		return nil, &rowFail{code: "duplicate_external_id", column: rp.header("external_id"),
			detail: map[string]string{"first_row": strconv.Itoa(first)}}
	}
	rp.seen[rec.ExternalID] = row
	return rec, nil
}

func (rp *rowParser) externalID(rec *Record) *rowFail {
	id, fail := rp.required("external_id")
	if fail != nil {
		return fail
	}
	if len(id) > 255 {
		return &rowFail{code: "external_id_too_long", column: rp.header("external_id")}
	}
	rec.ExternalID = id
	return nil
}

func (rp *rowParser) order(rec *Record) *rowFail {
	if fail := rp.externalID(rec); fail != nil {
		return fail
	}
	at, fail := rp.datetime("ordered_at")
	if fail != nil {
		return fail
	}
	amt, fail := rp.amount(rec.Currency)
	if fail != nil {
		return fail
	}
	if amt < 0 {
		return &rowFail{code: "sign_violates_kind", column: rp.header("amount"), detail: map[string]string{"kind": "order"}}
	}
	o := &Order{OrderedAt: at, Amount: amt, PaymentReference: rp.optional("payment_reference")}
	if s := rp.optional("merchant_status"); s != nil {
		o.MerchantStatus = *s
	}
	if c := rp.optional("customer_ref"); c != nil {
		m := hmac.New(sha256.New, rp.o.HashKey)
		m.Write([]byte(*c))
		o.CustomerRefHash = m.Sum(nil)
	}
	rec.Order = o
	return nil
}

var fxRatePattern = regexp.MustCompile(`^[0-9]{1,20}(\.[0-9]{1,18})?$`)

// signOK applies money rule M1.5 to a provider transaction kind.
func signOK(kind string, amount int64) bool {
	switch kind {
	case "capture", "refund_failure", "dispute_reversal", "reserve_release", "payout_return":
		return amount >= 0
	case "refund", "fee", "dispute", "reserve_hold":
		return amount <= 0
	default: // adjustment
		return true
	}
}

func (rp *rowParser) transaction(rec *Record) *rowFail {
	if fail := rp.externalID(rec); fail != nil {
		return fail
	}
	at, fail := rp.datetime("occurred_at")
	if fail != nil {
		return fail
	}
	rawKind, fail := rp.required("kind")
	if fail != nil {
		return fail
	}
	kind, ok := rp.p.KindMap[rawKind]
	if !ok { // never silently mapped to adjustment (WF-07)
		return &rowFail{code: "unknown_kind", column: rp.header("kind"), detail: map[string]string{"value": clip(rawKind)}}
	}
	amt, fail := rp.amount(rec.Currency)
	if fail != nil {
		return fail
	}
	t := &ProviderTransaction{OccurredAt: at, Kind: kind, Amount: amt}
	if v := rp.optional("fee"); v != nil {
		if t.Fee, fail = rp.parseMoney("fee", *v, rec.Currency, rp.header("fee")); fail != nil {
			return fail
		}
	}
	if t.Fee > 0 { // a fee credit is an adjustment (M1.5)
		return &rowFail{code: "sign_violates_kind", column: rp.header("fee"), detail: map[string]string{"field": "fee"}}
	}
	if kind == "fee" && t.Fee != 0 {
		return &rowFail{code: "fee_on_fee_kind", column: rp.header("fee")}
	}
	if !signOK(kind, amt) {
		return &rowFail{code: "sign_violates_kind", column: rp.header("amount"), detail: map[string]string{"kind": kind}}
	}
	net, err := money.Amount{Minor: amt, Currency: money.Code(rec.Currency)}.Add(money.Amount{Minor: t.Fee, Currency: money.Code(rec.Currency)})
	if err != nil {
		return &rowFail{code: "overflow", column: rp.header("amount")}
	}
	t.Net = net.Minor
	if v := rp.optional("net"); v != nil { // M1.6: net = gross + fee
		reported, fail := rp.parseMoney("net", *v, rec.Currency, rp.header("net"))
		if fail != nil {
			return fail
		}
		if reported != t.Net {
			return &rowFail{code: "net_mismatch", column: rp.header("net"),
				detail: map[string]string{"reported": strconv.FormatInt(reported, 10), "gross_plus_fee": strconv.FormatInt(t.Net, 10)}}
		}
	}
	if fail := rp.fx(t, rec.Currency); fail != nil {
		return fail
	}
	if t.SettlementDate, fail = rp.date("settlement_date", false); fail != nil {
		return fail
	}
	t.PayoutExternalID = rp.optional("payout_external_id")
	t.OrderReference = rp.optional("order_reference")
	t.PaymentReference = rp.optional("payment_reference")
	t.Description = rp.optional("description")
	rec.Transaction = t
	return nil
}

// fx records conversion evidence as reported, all or nothing (M5.1); the rate's direction is
// source currency -> record currency.
func (rp *rowParser) fx(t *ProviderTransaction, currency string) *rowFail {
	srcAmt, srcCur, rate := rp.optional("source_amount"), rp.optional("source_currency"), rp.optional("fx_rate")
	if srcAmt == nil && srcCur == nil {
		if rate != nil {
			return &rowFail{code: "incomplete_fx", column: rp.header("fx_rate")}
		}
		return nil
	}
	if srcAmt == nil || srcCur == nil {
		return &rowFail{code: "incomplete_fx", column: rp.header("source_amount")}
	}
	if *srcCur == currency {
		return &rowFail{code: "incomplete_fx", column: rp.header("source_currency"), detail: map[string]string{"reason": "same currency"}}
	}
	if _, err := money.Exponent(money.Code(*srcCur)); err != nil {
		return &rowFail{code: "unknown_currency", column: rp.header("source_currency"), detail: map[string]string{"value": clip(*srcCur)}}
	}
	v, fail := rp.parseMoney("source_amount", *srcAmt, *srcCur, rp.header("source_amount"))
	if fail != nil {
		return fail
	}
	if rate != nil && (!fxRatePattern.MatchString(*rate) || strings.Trim(*rate, "0.") == "") {
		return &rowFail{code: "invalid_fx_rate", column: rp.header("fx_rate"), detail: map[string]string{"value": clip(*rate)}}
	}
	if rate != nil {
		n := normaliseRate(*rate)
		rate = &n
	}
	t.SourceAmount, t.SourceCurrency, t.FxRate = &v, srcCur, rate
	return nil
}

func (rp *rowParser) payout(rec *Record) *rowFail {
	if fail := rp.externalID(rec); fail != nil {
		return fail
	}
	at, fail := rp.datetime("initiated_at")
	if fail != nil {
		return fail
	}
	amt, fail := rp.amount(rec.Currency)
	if fail != nil {
		return fail
	}
	if amt > 0 { // M1.4: a payout leaves the provider balance
		return &rowFail{code: "sign_violates_kind", column: rp.header("amount"), detail: map[string]string{"kind": "payout"}}
	}
	rawStatus, fail := rp.required("status")
	if fail != nil {
		return fail
	}
	status, ok := rp.p.StatusMap[rawStatus]
	if !ok {
		return &rowFail{code: "unknown_status", column: rp.header("status"), detail: map[string]string{"value": clip(rawStatus)}}
	}
	p := &Payout{InitiatedAt: at, Amount: amt, Status: status, DestinationAccountRef: rp.optional("destination_account_ref")}
	if p.ArrivalDate, fail = rp.date("arrival_date", false); fail != nil {
		return fail
	}
	if v := rp.optional("reported_member_count"); v != nil {
		n, err := strconv.ParseInt(*v, 10, 32)
		if err != nil || n < 0 {
			return &rowFail{code: "invalid_integer", column: rp.header("reported_member_count"), detail: map[string]string{"value": clip(*v)}}
		}
		c := int32(n)
		p.ReportedMemberCount = &c
	}
	rec.Payout = p
	return nil
}

func (rp *rowParser) bankLine(rec *Record) *rowFail {
	booked, fail := rp.date("booked_date", true)
	if fail != nil {
		return fail
	}
	amt, fail := rp.amount(rec.Currency)
	if fail != nil {
		return fail
	}
	if amt == 0 {
		return &rowFail{code: "zero_amount", column: rp.header("amount")}
	}
	b := &BankLine{BookedDate: *booked, Amount: amt, CounterpartyName: rp.optional("counterparty_name"),
		BankReference: rp.optional("bank_reference")}
	if b.ValueDate, fail = rp.date("value_date", false); fail != nil {
		return fail
	}
	if d := rp.optional("description"); d != nil {
		b.Description = *d
	}
	rec.BankLine = b
	if id := rp.optional("external_id"); id != nil {
		if len(*id) > 255 {
			return &rowFail{code: "external_id_too_long", column: rp.header("external_id")}
		}
		rec.ExternalID = *id
		return nil
	}
	// M8.3: no stable bank reference, so the identity is a hash of the line's content plus its
	// occurrence among identical lines of this file. Such records are marked synthetic.
	// Every content field takes part, so lines that differ in any of them never share an occurrence
	// counter; only lines identical in all of them are told apart by their order in the file.
	valueDate := ""
	if b.ValueDate != nil {
		valueDate = b.ValueDate.Format(time.DateOnly)
	}
	base := sha256.Sum256(fmt.Appendf(nil, "%s\x1f%s\x1f%d\x1f%s\x1f%s\x1f%s\x1f%s\x1f%s", rp.o.AccountID,
		b.BookedDate.Format(time.DateOnly), amt, rec.Currency, normalise(b.Description), valueDate,
		normalise(deref(b.CounterpartyName)), normalise(deref(b.BankReference))))
	rp.synthetic[base]++
	key := sha256.Sum256(fmt.Appendf(base[:], "\x1f%d", rp.synthetic[base]))
	rec.ExternalID, rec.Identity = "syn_"+hex.EncodeToString(key[:]), "synthetic"
	return nil
}

func normalise(s string) string { return strings.Join(strings.Fields(strings.ToLower(s)), " ") }

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// normaliseRate writes a decimal rate in its shortest form ("01.1000" -> "1.1"), so a re-export
// that formats the same rate differently is not a revision.
func normaliseRate(r string) string {
	intPart, frac, hasFrac := strings.Cut(r, ".")
	intPart = strings.TrimLeft(intPart, "0")
	if intPart == "" {
		intPart = "0"
	}
	if frac = strings.TrimRight(frac, "0"); !hasFrac || frac == "" {
		return intPart
	}
	return intPart + "." + frac
}

// cardData refuses a row whose text carries what looks like a card number: CommerceOS never stores
// card data (INV-PAY-3), and a merchant export can carry one in a description or reference by
// accident. Rejecting (rather than masking) keeps the stored record identical to the source row.
func (rp *rowParser) cardData(rec *Record) *rowFail {
	check := map[string]string{}
	switch {
	case rec.Order != nil:
		check["merchant_status"] = rec.Order.MerchantStatus
		check["payment_reference"] = deref(rec.Order.PaymentReference)
	case rec.Transaction != nil:
		t := rec.Transaction
		check["description"] = deref(t.Description)
		check["payment_reference"] = deref(t.PaymentReference)
		check["order_reference"] = deref(t.OrderReference)
	case rec.Payout != nil:
		check["destination_account_ref"] = deref(rec.Payout.DestinationAccountRef)
	case rec.BankLine != nil:
		b := rec.BankLine
		check["description"] = b.Description
		check["counterparty_name"] = deref(b.CounterpartyName)
		check["bank_reference"] = deref(b.BankReference)
		if rec.Identity == "provider" {
			check["external_id"] = rec.ExternalID
		}
	}
	for field, text := range check {
		if containsPAN(text) {
			return &rowFail{code: "possible_card_number", column: rp.header(field)}
		}
	}
	return nil
}

// containsPAN reports a plausible card number: 13 to 19 digits, written plain or in groups split
// by single spaces or dashes, with a card brand's prefix and length, passing the Luhn check. A
// candidate starts at a group boundary and may span adjacent groups, so a number next to a date
// or an invoice number is still found; requiring a brand prefix keeps 13-digit timestamps and
// long numeric references from being refused about one time in ten on Luhn alone.
func containsPAN(s string) bool {
	var groups []string // digit groups of the current run
	var buf [19]byte
	window := func(d string) bool { return brandLength(d) && luhn([]byte(d)) }
	check := func() bool {
		for i := range groups {
			n := 0
			for _, g := range groups[i:] {
				if n+len(g) > 19 {
					break
				}
				n += copy(buf[n:], g)
				if n >= 13 && window(string(buf[:n])) {
					return true
				}
			}
			// A long unseparated group is checked at every offset, but only near its ends: a
			// run of hundreds of digits is not a written card number, and scanning all of it
			// would let a digit-heavy file cost far more CPU than its size.
			if g := groups[i]; len(g) > 19 {
				for _, part := range []string{g[:min(len(g), 64)], g[max(0, len(g)-64):]} {
					for off := 0; off+13 <= len(part); off++ {
						for n := 13; n <= 19 && off+n <= len(part); n++ {
							if window(part[off : off+n]) {
								return true
							}
						}
					}
				}
			}
		}
		return false
	}
	start := -1
	for i := 0; i <= len(s); i++ {
		digit := i < len(s) && s[i] >= '0' && s[i] <= '9'
		switch {
		case digit && start < 0:
			start = i
		case digit:
		case start >= 0:
			groups = append(groups, s[start:i])
			start = -1
			// A single space or dash between digits continues the run; anything else ends it.
			if i+1 < len(s) && (s[i] == ' ' || s[i] == '-') && s[i+1] >= '0' && s[i+1] <= '9' {
				continue
			}
			if check() {
				return true
			}
			groups = groups[:0]
		}
	}
	return false
}

// brandLength reports whether d starts like a card number of its length (major brands' prefixes).
func brandLength(d string) bool {
	n := len(d)
	p2, _ := strconv.Atoi(d[:2])
	p3, _ := strconv.Atoi(d[:3])
	p4, _ := strconv.Atoi(d[:4])
	switch {
	case d[0] == '4': // Visa
		return n == 13 || n == 16 || n == 19
	case p2 >= 51 && p2 <= 55, p4 >= 2221 && p4 <= 2720: // Mastercard
		return n == 16
	case p2 == 34 || p2 == 37: // American Express
		return n == 15
	case p2 == 36 || p2 == 38 || p2 == 39 || (p3 >= 300 && p3 <= 305): // Diners Club
		return n >= 14 && n <= 19
	case p4 >= 3528 && p4 <= 3589: // JCB
		return n >= 16 && n <= 19
	case p4 == 6011, p3 >= 644 && p3 <= 649, p2 == 65, p2 == 62: // Discover, UnionPay
		return n >= 16 && n <= 19
	case p2 == 50 || (p2 >= 56 && p2 <= 69): // Maestro and other 5/6 ranges
		return n >= 16 && n <= 19
	}
	return false
}

func luhn(d []byte) bool {
	sum := 0
	for i := len(d) - 1; i >= 0; i-- {
		n := int(d[i] - '0')
		if (len(d)-1-i)%2 == 1 {
			if n *= 2; n > 9 {
				n -= 9
			}
		}
		sum += n
	}
	return sum%10 == 0
}
