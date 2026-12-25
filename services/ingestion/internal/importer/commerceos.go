package importer

import (
	"bytes"
	"cmp"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/profile"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/events"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

// The built-in commerceos connector (Part 05 §5.14.12, WF-40): the store's own orders, as announced on
// orders.v1, become canonical orders with a tender breakdown on the merchant's commerceos account. The
// revision of a record is the order's own version, never the order of arrival.

// StoreProvider is the provider of the account the connector writes to. Nothing else may.
const StoreProvider = "commerceos"

const (
	storeBatch     = 500 // order versions per import
	storePage      = 100 // merchants per lookup
	heldAfter      = 10 * time.Minute
	strandedEvery  = time.Hour
	storeRequester = "system:commerceos-connector"
)

// Reasons an order version is refused with (import_errors.reason_code).
const (
	reasonGoesBack      = "revision_goes_back"
	reasonConflicts     = "conflicts_with_another_revision"
	reasonInvalid       = "invalid_record"
	reasonDate          = "date_out_of_range"
	reasonTenderSum     = "tenders_do_not_sum"
	reasonTenderAmounts = "tender_amounts_invalid"
	reasonTenderOwner   = "tender_of_another_merchant"
)

// StoreOrder is one version of an order, as much of it as reconciliation needs. It is what waits in
// commerceos_order_versions.payload and what the import's raw object keeps.
type StoreOrder struct {
	Number   string        `json:"order_number"`
	Status   string        `json:"order_status"`
	Currency string        `json:"currency"`
	Total    int64         `json:"total_minor"`
	PlacedAt time.Time     `json:"placed_at"`
	Tenders  []StoreTender `json:"tenders"`
}

// StoreTender names either a payment intent or a stored-value account.
type StoreTender struct {
	Index           int    `json:"tender_index"`
	PaymentIntentID string `json:"payment_intent_id,omitempty"`
	StoredValueID   string `json:"stored_value_account_id,omitempty"`
	Amount          int64  `json:"amount_minor"`
	Captured        int64  `json:"captured_minor"`
	Refunded        int64  `json:"refunded_minor"`
}

// SeenOrder is an order event.
type SeenOrder struct {
	TenantID, MerchantID, OrderID, EventID string
	Version                                int
	Order                                  StoreOrder
}

// SeeOrder keeps an order version until everything its tenders name is known. Seeing it again changes nothing.
func (s *Service) SeeOrder(ctx context.Context, o SeenOrder) error {
	v := store.OrderVersion{OrderID: o.OrderID, Version: o.Version, MerchantID: o.MerchantID, EventID: o.EventID}
	for _, t := range o.Order.Tenders {
		if t.PaymentIntentID != "" {
			v.PaymentIntents = append(v.PaymentIntents, t.PaymentIntentID)
		} else {
			v.StoredValues = append(v.StoredValues, t.StoredValueID)
		}
	}
	var err error
	if v.Payload, err = json.Marshal(o.Order); err != nil {
		return err
	}
	return s.Store.InTenant(ctx, o.TenantID, func(tx store.Tx) error {
		_, err := tx.StageOrder(ctx, v)
		return err
	})
}

// SeeIntent keeps which provider account a payment intent belongs to.
func (s *Service) SeeIntent(ctx context.Context, tenantID, merchantID, intentID, accountID string) error {
	return s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		return tx.StageIntent(ctx, intentID, merchantID, accountID)
	})
}

// SeeStoredValue keeps whether a stored-value account is a gift card or store credit.
func (s *Service) SeeStoredValue(ctx context.Context, tenantID, accountID, kind string) error {
	return s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error { return tx.StageStoredValue(ctx, accountID, kind) })
}

// RunStores imports waiting orders every interval until ctx ends.
func (s *Service) RunStores(ctx context.Context, maint *pgxpool.Pool, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	var checked time.Time
	for {
		if time.Since(checked) >= strandedEvery {
			checked = time.Now()
			s.warnStranded(ctx, maint)
		}
		if err := s.ImportStores(ctx, maint); err != nil && ctx.Err() == nil {
			s.Log.Error("looking for waiting store orders failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// warnStranded names the merchants whose orders have no account to go to: nothing else would ever say so.
func (s *Service) warnStranded(ctx context.Context, maint *pgxpool.Pool) {
	stranded, err := store.Stranded(ctx, maint, heldAfter, storePage)
	if err != nil && ctx.Err() == nil {
		s.Log.Error("looking for store orders without an account failed", "error", err)
	}
	for _, m := range stranded {
		s.Log.Warn("store orders wait: the merchant has no active commerceos account", "tenant_id", m.TenantID,
			"merchant_id", m.MerchantID, "recorded_on", m.AccountID)
	}
	if len(stranded) == storePage {
		s.Log.Warn("more merchants may have store orders without an account; only the first are named", "named", storePage)
	}
}

// ImportStores imports what is ready, for every merchant once. One merchant's failure does not stop the next.
func (s *Service) ImportStores(ctx context.Context, maint *pgxpool.Pool) error {
	var after store.OrderSource
	for {
		page, err := store.WaitingSources(ctx, maint, after, storePage)
		if err != nil {
			return err
		}
		for _, src := range page {
			if err := s.importStore(ctx, src); err != nil && ctx.Err() == nil {
				s.Log.Error("importing store orders failed; they stay waiting", "tenant_id", src.TenantID,
					"merchant_id", src.MerchantID, "error", err)
			}
		}
		if len(page) < storePage || ctx.Err() != nil {
			return ctx.Err()
		}
		after = page[len(page)-1]
	}
}

func (s *Service) importStore(ctx context.Context, src store.OrderSource) error {
	for {
		var n int
		err := retry(ctx, func() (err error) { n, err = s.importStoreBatch(ctx, src); return err })
		if errors.Is(err, store.ErrConflict) { // another replica imported these; the next round sees what is left
			return nil
		}
		if err != nil {
			return err
		}
		if n < storeBatch {
			break
		}
	}
	var held int
	err := s.Store.InTenant(ctx, src.TenantID, func(tx store.Tx) (err error) {
		held, err = tx.HeldOrders(ctx, src.MerchantID, heldAfter)
		return err
	})
	if held > 0 {
		s.Log.Warn("store orders wait for a payment or stored-value event that names what paid them",
			"tenant_id", src.TenantID, "merchant_id", src.MerchantID, "versions", held, "longer_than", heldAfter.String())
	}
	return err
}

// storeRow is one order version on its way into an import: a record, or the reason it is refused.
type storeRow struct {
	store.OrderVersion
	line   []byte // as the raw object keeps it
	record *parse.Record
	reason string
}

// importStoreBatch turns up to storeBatch waiting versions of a merchant into one committed import, and
// returns how many it took. As for a file, everything commits in one transaction.
func (s *Service) importStoreBatch(ctx context.Context, src store.OrderSource) (int, error) {
	var rows []storeRow
	err := s.Store.InTenant(ctx, src.TenantID, func(tx store.Tx) error {
		vs, err := tx.ReadyOrders(ctx, src.MerchantID, storeBatch)
		if err != nil || len(vs) == 0 {
			return err
		}
		known, err := tx.KnownTenders(ctx, vs)
		if err != nil {
			return err
		}
		for _, v := range vs {
			r := storeRow{OrderVersion: v}
			var o StoreOrder
			if err := json.Unmarshal(v.Payload, &o); err != nil {
				return fmt.Errorf("importer: stored order %s version %d: %w", v.OrderID, v.Version, err)
			}
			if r.line, err = json.Marshal(struct {
				OrderID string     `json:"order_id"`
				Version int        `json:"version"`
				EventID string     `json:"event_id"`
				Order   StoreOrder `json:"order"`
			}{v.OrderID, v.Version, v.EventID, o}); err != nil {
				return err
			}
			if r.record, r.reason = canonicalOrder(v.MerchantID, o, known, time.Now()); r.record != nil {
				if err := r.record.Rehash(); err != nil {
					return err
				}
			}
			rows = append(rows, r)
		}
		return nil
	})
	if err != nil || len(rows) == 0 {
		return 0, err
	}

	var raw bytes.Buffer
	var months []store.Month
	for i, r := range rows {
		raw.Write(r.line)
		raw.WriteByte('\n')
		if r.record != nil {
			rows[i].record.Row = i + 1
			if m := store.MonthOf(r.record.PartitionTime()); !slices.Contains(months, m) {
				months = append(months, m)
			}
		}
	}
	obj, err := s.Objects.PutHashed(ctx, "raw/"+src.TenantID, &raw, 0)
	if err != nil {
		return 0, err
	}
	if err := s.Store.EnsurePartitions(ctx, src.TenantID, store.PartitionedTable[parse.KindOrder], months); err != nil {
		return 0, err
	}
	id, err := uuid.NewV7()
	if err != nil {
		return 0, err
	}
	imp := store.Import{ID: id.String(), MerchantID: src.MerchantID, AccountID: src.AccountID, Source: "event_stream",
		SourceKind: string(profile.Orders), Status: "received", FileSize: obj.Size, RawObjectURI: obj.Key,
		RequestedBy: storeRequester}
	return len(rows), s.Store.InTenant(ctx, src.TenantID, func(tx store.Tx) error {
		return s.commitStore(ctx, tx, imp, rows)
	})
}

// commitStore writes a batch and announces it, holding the same locks in the same order as commit.
func (s *Service) commitStore(ctx context.Context, tx store.Tx, imp store.Import, rows []storeRow) error {
	if err := tx.LockAccount(ctx, imp.AccountID); err != nil {
		return err
	}
	ids, versions := make([]string, len(rows)), make([]store.OrderVersion, len(rows))
	for i, r := range rows {
		ids[i], versions[i] = r.OrderID, r.OrderVersion
	}
	if waiting, err := tx.StillWaiting(ctx, versions); err != nil {
		return err
	} else if !waiting { // another replica had the account first
		return store.ErrConflict
	}
	if err := tx.CheckTendersNow(ctx); err != nil {
		return err
	}
	if err := tx.InsertImport(ctx, imp); err != nil {
		return err
	}
	last, err := tx.LastImported(ctx, ids)
	if err != nil {
		return err
	}
	key, err := s.tenantKey(tx.TenantID)
	if err != nil {
		return err
	}
	var snap bytes.Buffer
	enc := json.NewEncoder(&snap)
	counts := store.Counts{Rows: len(rows)}
	settled := make([]store.Settled, len(rows))
	var refused []parse.RowError
	for i, r := range rows {
		reason, detail := r.reason, map[string]string{"order_id": r.OrderID, "version": strconv.Itoa(r.Version)}
		if reason == "" && r.Version < last[r.OrderID] {
			reason = reasonGoesBack
		}
		if reason == "" {
			var u store.Upserted
			err := tx.Attempt(ctx, func(sp store.Tx) (err error) {
				u, err = sp.UpsertRevision(ctx, imp.ID, imp.MerchantID, imp.AccountID, r.record, r.Version)
				return err
			})
			constraint, tenders := store.TenderRefusal(err)
			switch {
			case errors.Is(err, store.ErrRevisionGoesBack):
				reason = reasonGoesBack
			case tenders && constraint != "":
				reason, detail["constraint"] = reasonInvalid, constraint
			case tenders:
				reason = reasonConflicts
			case err != nil:
				return err
			default:
				last[r.OrderID] = r.Version
				switch u.Outcome {
				case store.Created:
					counts.Created++
				case store.Unchanged:
					counts.Unchanged++
				case store.Revised: // the order moved on: no RecordRevised, it is not a provider's correction
					counts.Revised++
				}
				if err := enc.Encode(snapshot.Line{V: snapshot.Version, Row: i + 1, AccountID: imp.AccountID,
					RecordID: u.RecordID, Revision: u.Revision, Outcome: string(u.Outcome),
					ContentHash: hex.EncodeToString(r.record.ContentHash[:]), Record: r.record, TenderIDs: u.TenderIDs}); err != nil {
					return err
				}
			}
		}
		settled[i] = store.Settled{OrderID: r.OrderID, Version: r.Version, Refused: reason != ""}
		if reason != "" {
			counts.Errors++
			refused = append(refused, parse.RowError{Row: i + 1, ReasonCode: reason, RawRowHash: keyedHash(key, r.line), Detail: detail})
		}
	}
	if counts.Created > 0 { // a first record ties the merchant to the account; refused orders tie nothing
		if err := tx.BindSource(ctx, imp.MerchantID, imp.AccountID); err != nil {
			return err
		}
	}
	if err := tx.InsertErrors(ctx, imp.ID, refused); err != nil {
		return err
	}
	if err := tx.SettleOrders(ctx, imp.ID, settled); err != nil {
		return err
	}
	obj, err := s.Objects.PutHashed(ctx, "snapshots/"+tx.TenantID, &snap, 0)
	if err != nil {
		return fmt.Errorf("importer: store snapshot: %w", err)
	}
	meta := events.Meta{TenantID: tx.TenantID, MerchantID: imp.MerchantID, CorrelationID: imp.ID,
		CausationID: imp.ID, OccurredAt: time.Now().UTC()}
	return s.announce(ctx, tx, imp, meta, counts, obj)
}

func keyedHash(key, line []byte) (out [32]byte) {
	h := hmac.New(sha256.New, key)
	h.Write(line)
	copy(out[:], h.Sum(nil))
	return out
}

// canonicalOrder is the record of an order version, or why there can be none.
func canonicalOrder(merchantID string, o StoreOrder, known store.Known, now time.Time) (*parse.Record, string) {
	// The database creates record partitions from 2000 to one year ahead; a day less keeps clear of the edge.
	if o.PlacedAt.Year() < 2000 || o.PlacedAt.After(now.AddDate(1, 0, -1)) {
		return nil, reasonDate
	}
	rec := &parse.Record{Kind: parse.KindOrder, ExternalID: o.Number, Identity: "provider", Currency: o.Currency,
		Order: &parse.Order{OrderedAt: o.PlacedAt.UTC().Truncate(time.Microsecond), Amount: o.Total, MerchantStatus: o.Status}}
	left := o.Total
	seen := map[int]bool{}
	for _, t := range o.Tenders {
		c := parse.Tender{Index: t.Index, Amount: t.Amount, Captured: t.Captured, Refunded: t.Refunded}
		if seen[t.Index] || t.Index < 1 || t.Index > math.MaxInt16 || t.Amount < 1 || t.Refunded < 0 || t.Refunded > t.Captured || t.Captured > t.Amount {
			return nil, reasonTenderAmounts
		}
		seen[t.Index] = true
		if t.PaymentIntentID != "" {
			in := known.Intents[t.PaymentIntentID]
			if in.MerchantID != merchantID {
				return nil, reasonTenderOwner
			}
			c.Kind, c.ProviderAccountID, c.PaymentIntentID = parse.TenderProvider, in.AccountID, t.PaymentIntentID
		} else {
			if t.Captured != t.Amount { // stored value is spent when the order is placed
				return nil, reasonTenderAmounts
			}
			c.Kind, c.StoredValueID = known.StoredValues[t.StoredValueID], t.StoredValueID
		}
		if t.Amount > left { // also keeps the sum from overflowing
			return nil, reasonTenderSum
		}
		left -= t.Amount
		rec.Order.Tenders = append(rec.Order.Tenders, c)
	}
	if left != 0 {
		return nil, reasonTenderSum
	}
	slices.SortFunc(rec.Order.Tenders, func(a, b parse.Tender) int { return cmp.Compare(a.Index, b.Index) })
	return rec, ""
}
