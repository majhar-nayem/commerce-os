package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/libs/go/recon"
)

// InsertResults writes a run's queryable results in the completion transaction, so they become
// visible together with the completed status or not at all (atomic visibility, WF-09). createdAt is
// the run's requested_at: it picks the result partitions. Rows go in as arrays through unnest, a
// chunk per statement: COPY is not available under row-level security.
func (tx Tx) InsertResults(ctx context.Context, runID string, createdAt time.Time, res *recon.Result) error {
	b := &pgx.Batch{}
	for lo := 0; lo < len(res.Items); lo += chunk {
		part := res.Items[lo:min(lo+chunk, len(res.Items))]
		var kind, rec, acct, outcome, cur, rule []string
		var group, trace []*string
		var rev, age []int32
		var amount, variance []int64
		for _, it := range part {
			kind, rec, acct, outcome, cur = append(kind, it.Kind), append(rec, it.RecordID), append(acct, it.AccountID),
				append(outcome, it.Outcome), append(cur, it.Currency)
			rule, group, trace = append(rule, it.RuleKey), append(group, opt(it.GroupID)), append(trace, opt(it.TraceID))
			rev, age = append(rev, int32(it.Revision)), append(age, int32(it.AgeDays))
			amount, variance = append(amount, it.Amount), append(variance, it.Variance)
		}
		b.Queue(`INSERT INTO reconciliation_items (tenant_id, run_id, run_created_at, record_kind, record_id, record_revision,
		           account_id, outcome, group_id, amount_minor, currency, variance_minor, age_days, rule_key, trace_id)
		         SELECT $1, $2, $3, k, r, v, a, o, g, am, c, va, ag, nullif(ru, ''), tr
		           FROM unnest($4::text[], $5::uuid[], $6::int[], $7::uuid[], $8::text[], $9::uuid[], $10::bigint[],
		                       $11::text[], $12::bigint[], $13::int[], $14::text[], $15::uuid[])
		                AS u(k, r, v, a, o, g, am, c, va, ag, ru, tr)`,
			tx.TenantID, runID, createdAt, kind, rec, rev, acct, outcome, group, amount, cur, variance, age, rule, trace)
	}
	var gID, gCard, gStatus, gRule, gCur, gTrace []string
	var gDir []*string
	var gVar []int64
	var gCount []int32
	var mGroup, mStatus, mKind, mRec, mRole []string
	var mRev []int32
	var mAmount []int64
	for _, g := range res.Groups {
		gID, gCard, gStatus, gRule, gCur, gTrace = append(gID, g.ID), append(gCard, g.Cardinality), append(gStatus, g.Status),
			append(gRule, g.RuleKey), append(gCur, g.Currency), append(gTrace, g.TraceID)
		gDir, gVar, gCount = append(gDir, opt(g.DirectiveID)), append(gVar, g.Variance), append(gCount, int32(len(g.Members)))
		for _, m := range g.Members {
			mGroup, mStatus, mKind, mRec, mRole = append(mGroup, g.ID), append(mStatus, g.Status), append(mKind, m.Kind),
				append(mRec, m.RecordID), append(mRole, m.Role)
			mRev, mAmount = append(mRev, int32(m.Revision)), append(mAmount, m.Amount)
		}
	}
	if len(gID) > 0 {
		b.Queue(`INSERT INTO match_groups (tenant_id, run_id, run_created_at, id, cardinality, status, rule_key, directive_id,
		           variance_minor, currency, member_count, trace_id)
		         SELECT $1, $2, $3, i, ca, s, nullif(ru, ''), d, v, c, n, tr
		           FROM unnest($4::uuid[], $5::text[], $6::text[], $7::text[], $8::uuid[], $9::bigint[], $10::text[],
		                       $11::int[], $12::uuid[]) AS u(i, ca, s, ru, d, v, c, n, tr)`,
			tx.TenantID, runID, createdAt, gID, gCard, gStatus, gRule, gDir, gVar, gCur, gCount, gTrace)
		b.Queue(`INSERT INTO match_group_members (tenant_id, run_id, run_created_at, group_id, group_status, record_kind,
		           record_id, record_revision, role, amount_minor)
		         SELECT $1, $2, $3, g, s, k, r, v, ro, a
		           FROM unnest($4::uuid[], $5::text[], $6::text[], $7::uuid[], $8::int[], $9::text[], $10::bigint[])
		                AS u(g, s, k, r, v, ro, a)`,
			tx.TenantID, runID, createdAt, mGroup, mStatus, mKind, mRec, mRev, mRole, mAmount)
	}
	for lo := 0; lo < len(res.Traces); lo += chunk {
		part := res.Traces[lo:min(lo+chunk, len(res.Traces))]
		var id, subject, rule, reason, detail []string
		for _, tr := range part {
			d, err := json.Marshal(tr.Detail)
			if err != nil {
				return err
			}
			id, subject, rule, reason, detail = append(id, tr.ID), append(subject, tr.SubjectRecordID), append(rule, tr.RuleKey),
				append(reason, tr.Reason), append(detail, string(d))
		}
		b.Queue(`INSERT INTO decision_traces (tenant_id, run_id, run_created_at, id, subject_record_id, rule_key, reason_code, trace)
		         SELECT $1, $2, $3, i, s, nullif(ru, ''), re, d::jsonb
		           FROM unnest($4::uuid[], $5::uuid[], $6::text[], $7::text[], $8::text[]) AS u(i, s, ru, re, d)`,
			tx.TenantID, runID, createdAt, id, subject, rule, reason, detail)
	}
	// One row per decomposition and component: the deferred sum trigger checks each at commit.
	for _, d := range res.Decompositions {
		banks := d.BankLineIDs
		if banks == nil {
			banks = []string{}
		}
		b.Queue(`INSERT INTO payout_decompositions (tenant_id, run_id, run_created_at, payout_id, provider_account_id,
		           payout_amount_minor, currency, components_sum_minor, residual_minor, bank_line_ids, status)
		         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid[], $11)`,
			tx.TenantID, runID, createdAt, d.PayoutID, d.AccountID, d.Amount, d.Currency, d.ComponentsSum, d.Residual, banks, d.Status)
		for _, c := range d.Components {
			b.Queue(`INSERT INTO payout_components (tenant_id, run_id, run_created_at, payout_id, component, amount_minor,
			           record_count) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
				tx.TenantID, runID, createdAt, d.PayoutID, c.Name, c.Amount, c.Count)
		}
	}
	if b.Len() == 0 {
		return nil
	}
	return tx.SendBatch(ctx, b).Close()
}

// chunk bounds the rows of one statement.
const chunk = 5000

func opt(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// ItemFilter selects result items.
type ItemFilter struct {
	Outcome string
	After   string // record id cursor
	Limit   int
}

// ListItems pages a completed run's items by record id.
func (tx Tx) ListItems(ctx context.Context, runID string, createdAt time.Time, f ItemFilter) ([]recon.Item, error) {
	rows, err := tx.Query(ctx, itemColumns+`
		 WHERE run_id = $1::uuid AND run_created_at = $2 AND ($3 = '' OR outcome = $3)
		   AND ($4 = '' OR record_id > $4::uuid)
		 ORDER BY record_id LIMIT $5`, runID, createdAt, f.Outcome, f.After, f.Limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanItem)
}

const itemColumns = `
		SELECT record_id::text, record_revision, record_kind, account_id::text, outcome, coalesce(group_id::text, ''),
		       amount_minor, currency, variance_minor, age_days, coalesce(rule_key, ''), coalesce(trace_id::text, '')
		  FROM reconciliation_items`

func scanItem(r pgx.CollectableRow) (recon.Item, error) {
	var it recon.Item
	err := r.Scan(&it.RecordID, &it.Revision, &it.Kind, &it.AccountID, &it.Outcome, &it.GroupID, &it.Amount,
		&it.Currency, &it.Variance, &it.AgeDays, &it.RuleKey, &it.TraceID)
	return it, err
}

// GetItem reads a completed run's verdict on one record.
func (tx Tx) GetItem(ctx context.Context, runID string, createdAt time.Time, recordID string) (recon.Item, error) {
	items, err := tx.ItemsOf(ctx, runID, createdAt, []string{recordID})
	if err != nil {
		return recon.Item{}, err
	}
	if len(items) == 0 {
		return recon.Item{}, ErrNotFound
	}
	return items[0], nil
}

// ItemsOf reads a run's verdicts on some records, by record id; a record without one is left out.
func (tx Tx) ItemsOf(ctx context.Context, runID string, createdAt time.Time, recordIDs []string) ([]recon.Item, error) {
	rows, err := tx.Query(ctx, itemColumns+`
		 WHERE run_id = $1::uuid AND run_created_at = $2 AND record_id = ANY($3::uuid[]) ORDER BY record_id`,
		runID, createdAt, recordIDs)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanItem)
}

// GetTrace reads a decision trace of a run.
func (tx Tx) GetTrace(ctx context.Context, runID string, createdAt time.Time, id string) (recon.Trace, error) {
	var t recon.Trace
	var detail []byte
	err := tx.QueryRow(ctx, `
		SELECT id::text, subject_record_id::text, coalesce(rule_key, ''), reason_code, trace
		  FROM decision_traces WHERE run_id = $1::uuid AND run_created_at = $2 AND id = $3::uuid`, runID, createdAt, id).
		Scan(&t.ID, &t.SubjectRecordID, &t.RuleKey, &t.Reason, &detail)
	if err != nil {
		return t, notFound(err)
	}
	return t, json.Unmarshal(detail, &t.Detail)
}

// GetGroup reads a match group of a run, with the number of its members in place of the members.
func (tx Tx) GetGroup(ctx context.Context, runID string, createdAt time.Time, id string) (GroupHead, error) {
	var g GroupHead
	err := tx.QueryRow(ctx, `
		SELECT id::text, cardinality, status, coalesce(rule_key, ''), coalesce(directive_id::text, ''), variance_minor,
		       currency, member_count
		  FROM match_groups WHERE run_id = $1::uuid AND run_created_at = $2 AND id = $3::uuid`, runID, createdAt, id).
		Scan(&g.ID, &g.Cardinality, &g.Status, &g.RuleKey, &g.DirectiveID, &g.Variance, &g.Currency, &g.MemberCount)
	return g, notFound(err)
}

// GroupHead is a match group without its members.
type GroupHead struct {
	ID          string `json:"id"`
	Cardinality string `json:"cardinality"`
	Status      string `json:"status"`
	RuleKey     string `json:"rule_key,omitempty"`
	DirectiveID string `json:"directive_id,omitempty"` // set when a person's decision formed it
	Variance    int64  `json:"variance_minor"`
	Currency    string `json:"currency"`
	MemberCount int    `json:"member_count"`
}

// ListDecompositions returns a completed run's payout decompositions with their components.
func (tx Tx) ListDecompositions(ctx context.Context, runID string, createdAt time.Time) ([]recon.Decomposition, error) {
	rows, err := tx.Query(ctx, `
		SELECT payout_id::text, provider_account_id::text, payout_amount_minor, currency, components_sum_minor,
		       residual_minor, bank_line_ids::text[], status
		  FROM payout_decompositions WHERE run_id = $1::uuid AND run_created_at = $2 ORDER BY payout_id`, runID, createdAt)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (recon.Decomposition, error) {
		var d recon.Decomposition
		err := r.Scan(&d.PayoutID, &d.AccountID, &d.Amount, &d.Currency, &d.ComponentsSum, &d.Residual, &d.BankLineIDs, &d.Status)
		return d, err
	})
	if err != nil || len(out) == 0 {
		return out, err
	}
	idx := map[string]int{}
	for i, d := range out {
		idx[d.PayoutID] = i
	}
	crow, err := tx.Query(ctx, `SELECT payout_id::text, component, amount_minor, record_count FROM payout_components
	                            WHERE run_id = $1::uuid AND run_created_at = $2 ORDER BY payout_id, component`, runID, createdAt)
	if err != nil {
		return nil, err
	}
	defer crow.Close()
	for crow.Next() {
		var pid string
		var c recon.Component
		if err := crow.Scan(&pid, &c.Name, &c.Amount, &c.Count); err != nil {
			return nil, err
		}
		if i, ok := idx[pid]; ok {
			out[i].Components = append(out[i].Components, c)
		}
	}
	return out, crow.Err()
}
