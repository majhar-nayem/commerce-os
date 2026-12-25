package carrier

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Sandbox is a carrier that exists only in this process: no parcel moves and no network call is made. What
// it answers follows from the request alone, so a repeat always gets the first answer.
//
// The postal code 00000 is an address it does not find.
type Sandbox struct{}

const (
	sandboxTolerance = 5 * time.Minute
	sandboxNoAddress = "00000"
)

// Modes implements Adapter.
func (Sandbox) Modes() []string { return []string{"sandbox"} }

// Services implements Adapter.
func (Sandbox) Services() []string { return []string{"standard", "express"} }

// CreateLabel implements Adapter.
func (Sandbox) CreateLabel(_ context.Context, a Account, r LabelRequest) (Label, error) {
	if r.To.PostalCode == sandboxNoAddress {
		return Label{}, &Refused{Code: "address_not_found"}
	}
	sum := sha256.Sum256([]byte(a.ID + "|" + r.ShipmentID))
	tracking := "SBX" + strings.ToUpper(hex.EncodeToString(sum[:8]))
	var b strings.Builder
	fmt.Fprintf(&b, "SANDBOX LABEL - NOT FOR SHIPPING\n%s  %s\nOrder %s\n\n", tracking, r.Service, r.OrderNumber)
	for _, line := range []string{r.To.Name, r.To.Line1, r.To.Line2, strings.TrimSpace(r.To.PostalCode + " " + r.To.City),
		r.To.Region, r.To.Country, r.To.Phone} {
		if line != "" {
			b.WriteString(line + "\n")
		}
	}
	return Label{TrackingNumber: tracking, ContentType: "text/plain; charset=utf-8", Data: []byte(b.String())}, nil
}

// VoidLabel implements Adapter.
func (Sandbox) VoidLabel(context.Context, Account, string, string) error { return nil }

var (
	sandboxStatuses = map[string]string{"IN_TRANSIT": "in_transit", "DELIVERED": "delivered",
		"EXCEPTION": "exception", "RETURNED": "returned_to_sender"}
	wordRE     = regexp.MustCompile(`^[A-Z][A-Z_]{0,39}$`)
	reasonRE   = regexp.MustCompile(`^[a-z0-9_]{1,64}$`)
	idRE       = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`) // no colon: "unverified:" is ours
	trackingRE = regexp.MustCompile(`^[A-Z0-9-]{4,64}$`)
)

// Sign makes the signature header of a sandbox webhook: "t=<unix seconds>,v1=<hex HMAC-SHA256 of
// "<t>.<body>">".
func Sign(secret string, body []byte, at time.Time) string {
	t := strconv.FormatInt(at.Unix(), 10)
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(t + "."))
	m.Write(body)
	return "t=" + t + ",v1=" + hex.EncodeToString(m.Sum(nil))
}

// VerifyWebhook implements Adapter.
func (Sandbox) VerifyWebhook(secret string, body []byte, signature string, now time.Time) (Event, error) {
	ts, _, ok := strings.Cut(strings.TrimPrefix(signature, "t="), ",")
	sec, err := strconv.ParseInt(ts, 10, 64)
	if !ok || err != nil || secret == "" {
		return Event{}, ErrSignature
	}
	at := time.Unix(sec, 0)
	if !hmac.Equal([]byte(Sign(secret, body, at)), []byte(signature)) || now.Sub(at).Abs() > sandboxTolerance {
		return Event{}, ErrSignature
	}
	var m struct {
		ID             string    `json:"id"`
		Type           string    `json:"type"`
		TrackingNumber string    `json:"tracking_number"`
		Status         string    `json:"status"`
		ReasonCode     string    `json:"reason_code"`
		OccurredAt     time.Time `json:"occurred_at"`
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	if dec.Decode(&m) != nil || dec.Decode(&struct{}{}) != io.EOF {
		return Event{}, ErrPayload
	}
	if !idRE.MatchString(m.ID) || m.Type != "tracking" || !trackingRE.MatchString(m.TrackingNumber) || !wordRE.MatchString(m.Status) ||
		m.OccurredAt.Year() < 2000 || m.OccurredAt.After(now.Add(24*time.Hour)) {
		return Event{}, ErrPayload
	}
	e := Event{ID: m.ID, Type: m.Type, TrackingNumber: m.TrackingNumber, Status: m.Status, Mapped: sandboxStatuses[m.Status], OccurredAt: m.OccurredAt}
	if reasonRE.MatchString(m.ReasonCode) {
		e.ReasonCode = m.ReasonCode
	}
	return e, nil
}
