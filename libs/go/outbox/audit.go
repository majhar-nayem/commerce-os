package outbox

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"regexp"
	"slices"
	"time"

	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
)

// The audit topic and its event type (WF-15).
const (
	TopicAudit = "platform.audit.v1"
	TypeAudit  = "commerceos.platform.audit.recorded.v1"

	maxAuditDetails = 16 << 10
)

// Audit is one entry a service asks for (INV-A-1..3), the twin of libs/ts/runtime/src/audit.ts.
type Audit struct {
	ActorType string // user | api_key | service | system
	ActorID   string
	ClientIP  string // the caller's address as the edge saw it; empty when not known
	Action    string // "<subject>.<verb>"; the service's name is put before it
	Subject   string // its type
	SubjectID string
	// Details are identifiers, codes and amounts. Never what a person wrote: an entry can never be erased.
	Details map[string]any
}

var (
	auditAction  = regexp.MustCompile(`^[a-z_]+(\.[a-z_]+)+$`)
	auditActors  = []string{"user", "api_key", "service", "system"}
	auditSource  = regexp.MustCompile(`^[a-z_]{2,40}$`)
	auditID      = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
	auditSubject = regexp.MustCompile(`^[a-z_]{1,40}$`)
)

// AuditEvent wraps an entry for the outbox, in the transaction of the change it records. Platform's audit
// writer skips a request that it can never record, so what it would refuse is an error here, and the change
// fails with it.
func AuditEvent(source string, m Meta, a Audit) (Row, error) {
	details, err := json.Marshal(a.Details)
	if err != nil {
		return Row{}, err
	}
	if a.Details == nil {
		details = []byte("{}")
	}
	action := source + "." + a.Action
	request := m.CausationID
	if request == "" {
		request = m.CorrelationID
	}
	if !auditSource.MatchString(source) || !auditID.MatchString(m.TenantID) || m.MerchantID != "" && !auditID.MatchString(m.MerchantID) ||
		len(request) > 200 {
		return Row{}, fmt.Errorf("outbox: the audit writer would refuse %s: its service, tenant, merchant or request is malformed", action)
	}
	if !auditAction.MatchString(action) || len(action) > 120 || !auditSubject.MatchString(a.Subject) ||
		!slices.Contains(auditActors, a.ActorType) || a.ActorID == "" || len(a.ActorID) > 200 || a.SubjectID == "" || len(a.SubjectID) > 200 || len(details) > maxAuditDetails {
		return Row{}, fmt.Errorf("outbox: the audit writer would refuse %s on %s", action, a.Subject)
	}
	m.PartitionKey = m.TenantID // a tenant's chain is one sequence
	if m.OccurredAt.IsZero() {
		m.OccurredAt = time.Now().UTC()
	}
	return Event(source, m, TopicAudit, TypeAudit, &platformv1.AuditRecorded{
		ActorType: a.ActorType, ActorId: a.ActorID, Action: action, SubjectType: a.Subject, SubjectId: a.SubjectID,
		RequestId: request, ClientIp: AuditIP(a.ClientIP), DetailsJson: string(details),
	})
}

// AuditIP returns the address, or nothing for what the audit log could not store (inet has no zones).
func AuditIP(s string) string {
	a, err := netip.ParseAddr(s)
	if err != nil || a.Zone() != "" {
		return ""
	}
	return a.String()
}
