// Package replica keeps one service database's replica_* tables (db/shared/0001_tenancy_replica.sql) in
// step with platform.tenancy.v1: merchants, provider accounts, tenant settings and role bindings. Every
// event carries one row's whole state at one version, so applying it is "keep the highest version":
// replays and reorderings change nothing, and no inbox is needed.
//
// Who may do what in every service rests on these rows, so an event is taken only if it is well formed
// and platform's own. A malformed one is logged and skipped [OPEN: dead-letter topic with an alert];
// anything else is retried, holding the partition, so a revocation is never lost. The reading
// position is stored with the rows (consumer.go), so restoring a database restores both.
package replica

import (
	"errors"
	"fmt"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
)

const (
	typeSettings = "commerceos.platform.tenant.settings_changed.v1"
	typeMerchant = "commerceos.platform.merchant.changed.v1"
	typeAccount  = "commerceos.platform.provider_account.changed.v1"
	typeBinding  = "commerceos.platform.role_binding.changed.v1"
)

// ErrMalformed marks an event that can never apply.
var ErrMalformed = errors.New("malformed tenancy event")

// Change is one row's new state, ready to write.
type Change struct {
	EventID, Type, RowID string
	Version              int64
	sql                  string
	args                 []any
}

const upsertSettings = `
	INSERT INTO replica_tenant_settings AS r (tenant_id, source_event_id, source_version, tolerance_ceiling_abs_minor,
	       tolerance_ceiling_bps, status)
	VALUES ($1, $2, $3, $4, $5, $6)
	ON CONFLICT (tenant_id) DO UPDATE SET source_event_id = EXCLUDED.source_event_id,
	       source_version = EXCLUDED.source_version, tolerance_ceiling_abs_minor = EXCLUDED.tolerance_ceiling_abs_minor,
	       tolerance_ceiling_bps = EXCLUDED.tolerance_ceiling_bps, status = EXCLUDED.status, updated_at = now()
	 WHERE r.source_version < EXCLUDED.source_version`

const upsertMerchant = `
	INSERT INTO replica_merchants AS r (tenant_id, source_event_id, source_version, id, timezone, reporting_currency,
	       approval_threshold_minor, review_variance_threshold_minor, status)
	VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
	ON CONFLICT (tenant_id, id) DO UPDATE SET source_event_id = EXCLUDED.source_event_id,
	       source_version = EXCLUDED.source_version, timezone = EXCLUDED.timezone,
	       reporting_currency = EXCLUDED.reporting_currency, approval_threshold_minor = EXCLUDED.approval_threshold_minor,
	       review_variance_threshold_minor = EXCLUDED.review_variance_threshold_minor, status = EXCLUDED.status,
	       updated_at = now()
	 WHERE r.source_version < EXCLUDED.source_version`

const upsertAccount = `
	INSERT INTO replica_provider_accounts AS r (tenant_id, source_event_id, source_version, id, merchant_id, provider,
	       account_kind, currency, settlement_tz, status)
	VALUES ($1, $2, $3, $4, $5, $6, $7, NULLIF($8, ''), NULLIF($9, ''), $10)
	ON CONFLICT (tenant_id, id) DO UPDATE SET source_event_id = EXCLUDED.source_event_id,
	       source_version = EXCLUDED.source_version, merchant_id = EXCLUDED.merchant_id, provider = EXCLUDED.provider,
	       account_kind = EXCLUDED.account_kind, currency = EXCLUDED.currency, settlement_tz = EXCLUDED.settlement_tz,
	       status = EXCLUDED.status, updated_at = now()
	 WHERE r.source_version < EXCLUDED.source_version`

// A revoked binding never becomes active again, whatever version says so: a new grant is a new ID.
const upsertBinding = `
	INSERT INTO replica_role_bindings AS r (tenant_id, source_event_id, source_version, id, principal_type, principal_id,
	       role, merchant_id, revoked)
	VALUES ($1, $2, $3, $4, $5, $6, $7, NULLIF($8, '')::uuid, $9)
	ON CONFLICT (tenant_id, id) DO UPDATE SET source_event_id = EXCLUDED.source_event_id,
	       source_version = EXCLUDED.source_version, principal_type = EXCLUDED.principal_type,
	       principal_id = EXCLUDED.principal_id, role = EXCLUDED.role, merchant_id = EXCLUDED.merchant_id,
	       revoked = EXCLUDED.revoked, updated_at = now()
	 WHERE r.source_version < EXCLUDED.source_version AND (EXCLUDED.revoked OR NOT r.revoked)`

// Decode reads a record; ok is false for an event type the replica does not need.
func Decode(value []byte) (c Change, ok bool, err error) {
	var env eventsv1.Envelope
	if err := proto.Unmarshal(value, &env); err != nil {
		return c, false, fmt.Errorf("%w: envelope: %v", ErrMalformed, err)
	}
	bad := func(why string) (Change, bool, error) {
		return Change{}, false, fmt.Errorf("%w: %s (%s, event %s)", ErrMalformed, why, env.GetType(), env.GetId())
	}
	c.Type = env.GetType()
	var msg proto.Message
	switch c.Type {
	case typeSettings:
		msg = &platformv1.TenantSettingsChanged{}
	case typeMerchant:
		msg = &platformv1.MerchantChanged{}
	case typeAccount:
		msg = &platformv1.ProviderAccountChanged{}
	case typeBinding:
		msg = &platformv1.RoleBindingChanged{}
	default:
		return Change{}, false, nil
	}
	if env.GetSource() != "platform" {
		return bad(fmt.Sprintf("source %q", env.GetSource()))
	}
	if err := (proto.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(env.GetData(), msg); err != nil {
		return bad("payload: " + err.Error())
	}
	tenant, event := env.GetTenantId(), env.GetId()
	if !isID(tenant) || !isID(event) {
		return bad("tenant or event ID is not a UUID")
	}
	c.EventID = event

	// The merchant is in the envelope and in the payload; "" means the whole tenant, for bindings only.
	merchant, principal := "", ""
	switch m := msg.(type) {
	case *platformv1.TenantSettingsChanged:
		if m.GetTenantId() != tenant {
			return bad("another tenant's settings")
		}
		c.RowID, c.Version, c.sql = tenant, m.GetVersion(), upsertSettings
		c.args = []any{m.GetToleranceCeilingAbsMinor(), m.GetToleranceCeilingBps(), m.GetStatus()}
	case *platformv1.MerchantChanged:
		merchant = m.GetMerchantId()
		c.RowID, c.Version, c.sql = merchant, m.GetVersion(), upsertMerchant
		c.args = []any{c.RowID, m.GetTimezone(), m.GetReportingCurrency(), m.GetApprovalThresholdMinor(),
			m.GetReviewVarianceThresholdMinor(), m.GetStatus()}
	case *platformv1.ProviderAccountChanged:
		merchant = m.GetMerchantId()
		if !isID(merchant) {
			return bad("no merchant")
		}
		c.RowID, c.Version, c.sql = m.GetAccountId(), m.GetVersion(), upsertAccount
		c.args = []any{c.RowID, merchant, m.GetProvider(), m.GetAccountKind(), m.GetCurrency(), m.GetSettlementTz(), m.GetStatus()}
	case *platformv1.RoleBindingChanged:
		merchant, principal = m.GetMerchantId(), m.GetPrincipalId()
		if !isID(principal) || (merchant != "" && !isID(merchant)) || m.GetRole() == "" {
			return bad("principal, merchant or role")
		}
		c.RowID, c.Version, c.sql = m.GetBindingId(), m.GetVersion(), upsertBinding
		c.args = []any{c.RowID, m.GetPrincipalType(), principal, m.GetRole(), merchant, m.GetRevoked()}
	}
	switch {
	case !isID(c.RowID):
		return bad("the row's ID is not a UUID")
	case merchant != env.GetMerchantId():
		// A binding whose merchant got lost would otherwise cover every merchant of the tenant.
		return bad("the payload's merchant is not the envelope's")
	case c.Version < 1:
		return bad("version below 1")
	}
	c.args = append([]any{tenant, event, c.Version}, c.args...)
	return c, true, nil
}

// isID accepts the plain 36-character form only, so equal IDs are equal strings.
func isID(s string) bool {
	u, err := uuid.Parse(s)
	return err == nil && u.String() == s
}
