// Package core holds what the dispatcher's use cases share: refusals a caller can act on, who is calling,
// and what each role may do.
package core

import (
	"context"
	"fmt"
	"math/rand/v2"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
)

// Error is a refusal the caller can act on; the HTTP adapter turns it into a problem document.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// Invalid is a request that can never be accepted as sent.
func Invalid(format string, a ...any) *Error {
	return &Error{Status: 422, Code: "invalid_request", Message: fmt.Sprintf(format, a...)}
}

// NotFound names what the caller asked for, whether it does not exist or is not theirs to see.
func NotFound(what string) *Error {
	return &Error{Status: 404, Code: "not_found", Message: "no such " + what}
}

// Forbidden is for a caller who may see the thing but not do this with it.
func Forbidden(why string) *Error { return &Error{Status: 403, Code: "forbidden", Message: why} }

// Conflict is a request the current state refuses.
func Conflict(code, format string, a ...any) *Error {
	return &Error{Status: 409, Code: code, Message: fmt.Sprintf(format, a...)}
}

// Principal is a console caller, as the gateway asserted it.
type Principal struct {
	Type string // "user" or "api_key"
	ID   string
	// For the audit log: the request it came with, and from where (empty when not known).
	CorrelationID string
	ClientIP      string
}

// Audit records what a person did, in the transaction that does it (WF-15). details never hold a URL, a
// secret, a text somebody wrote or a recipient. An empty merchantID means the whole tenant.
func Audit(ctx context.Context, tx store.Tx, p Principal, merchantID, action, subject, id string, details map[string]any) error {
	row, err := outbox.AuditEvent("dispatcher", outbox.Meta{TenantID: tx.TenantID, MerchantID: merchantID, CorrelationID: p.CorrelationID},
		outbox.Audit{ActorType: p.Type, ActorID: p.ID, ClientIP: p.ClientIP, Action: action, Subject: subject, SubjectID: id, Details: details})
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, row)
}

// Roles that may work with each part (Part 05 §5.4).
var (
	WebhookRoles  = []string{"admin", "integrator"}
	TemplateRoles = []string{"admin", "merchandiser"}
	MessageRoles  = []string{"admin", "order_manager", "support_agent", "support_lead"}
)

// Access says which roles an action needs.
type Access struct {
	What  string   // what a caller without any role is told does not exist
	Roles []string // empty: any role over the merchant
	// Write marks a change: only a person may make one (API keys and agents read), and only for a merchant
	// that is active.
	Write bool
}

// Check decides whether p may act on something of merchantID; empty means it belongs to the whole tenant,
// which takes a role without a merchant. Someone with no role over it learns nothing about it (404).
func Check(ctx context.Context, tx store.Tx, p Principal, merchantID string, a Access) error {
	seen, err := tx.HasRole(ctx, p.Type, p.ID, merchantID, nil)
	if err != nil {
		return err
	}
	if !seen {
		return NotFound(a.What)
	}
	if len(a.Roles) > 0 {
		ok, err := tx.HasRole(ctx, p.Type, p.ID, merchantID, a.Roles)
		if err != nil {
			return err
		}
		if !ok {
			return Forbidden("this needs one of the roles " + strings.Join(a.Roles, ", "))
		}
	}
	if !a.Write {
		return nil
	}
	if p.Type != "user" {
		return Forbidden("API keys may only read here")
	}
	if merchantID == "" {
		return nil
	}
	switch status, err := tx.MerchantStatus(ctx, merchantID); {
	case err != nil:
		return err
	case status == "":
		return NotFound("merchant")
	case status != "active":
		return Conflict("merchant_inactive", "the merchant is %s", status)
	}
	return nil
}

// ID parses an id from a path; anything that is not a plain UUID names nothing.
func ID(id, what string) (string, error) {
	u, err := uuid.Parse(id)
	if err != nil || len(id) != 36 {
		return "", NotFound(what)
	}
	return u.String(), nil
}

// OptionalID parses an optional id from a query; nil means it was not given.
func OptionalID(id, field string) (*string, error) {
	if id == "" {
		return nil, nil
	}
	u, err := uuid.Parse(id)
	if err != nil || len(id) != 36 {
		return nil, Invalid("%s must be a UUID", field)
	}
	s := u.String()
	return &s, nil
}

// Text checks a display string: well-formed UTF-8, no control characters, at most max characters.
func Text(s, field string, max int) error {
	if !utf8.ValidString(s) || utf8.RuneCountInString(s) > max || strings.ContainsFunc(s, unicode.IsControl) {
		return Invalid("%s must be at most %d characters of text without control characters", field, max)
	}
	return nil
}

// Nullable turns "" into NULL.
func Nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// Page bounds a requested page size.
func Page(limit int) int {
	if limit <= 0 {
		return 50
	}
	return min(limit, 100)
}

// Jitter spreads a wait over 75% to 125% of d, so what failed together does not come back together.
func Jitter(d time.Duration) time.Duration {
	return d*3/4 + rand.N(d/2+1)
}

// AfterCall gives the database a few seconds to record what an outside call did, even when the process is
// shutting down: an effect nobody wrote down is one somebody repeats.
func AfterCall(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
}
