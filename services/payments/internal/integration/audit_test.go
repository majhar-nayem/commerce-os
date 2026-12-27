//go:build integration

package integration

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/commands"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/payments"
)

// entry is one audit request as the outbox holds it.
type entry struct {
	Action, Actor, Subject, IP, Request, Merchant string
	Details                                       map[string]any
}

// audited reads the tenant's audit requests after the first skip ones.
func (f *fixture) audited(skip int) (out []entry) {
	f.t.Helper()
	rows, err := f.admin.Query(context.Background(), `SELECT payload FROM outbox_events
		WHERE tenant_id = $1 AND topic = 'platform.audit.v1' AND partition_key = $1::text ORDER BY id OFFSET $2`, f.tenant, skip)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var raw []byte
		var env eventsv1.Envelope
		var rec platformv1.AuditRecorded
		if err := errors.Join(rows.Scan(&raw), proto.Unmarshal(raw, &env), proto.Unmarshal(env.Data, &rec)); err != nil {
			f.t.Fatal(err)
		}
		e := entry{Action: rec.Action, Actor: rec.ActorType + ":" + rec.ActorId, Subject: rec.SubjectType + ":" + rec.SubjectId,
			IP: rec.ClientIp, Request: rec.RequestId, Merchant: env.MerchantId}
		if err := json.Unmarshal([]byte(rec.DetailsJson), &e.Details); err != nil {
			f.t.Fatal(err)
		}
		out = append(out, e)
	}
	if rows.Err() != nil {
		f.t.Fatal(rows.Err())
	}
	return out
}

// Every request by orders or exceptions leaves exactly one entry, and a refused or repeated one none (WF-15).
func TestEveryRequestLeavesOneAuditEntry(t *testing.T) {
	f := setup(t, "manual")
	correlation := uuid.NewString()
	seen := 0
	// check wants one new entry with this action, or none when action is empty.
	check := func(what, action, actor, subject, request string, details map[string]any) {
		t.Helper()
		got := f.audited(seen)
		if action == "" {
			if len(got) != 0 {
				t.Fatalf("%s was recorded: %+v", what, got)
			}
			return
		}
		if len(got) != 1 {
			t.Fatalf("%s: %d entries, want 1", what, len(got))
		}
		seen++
		if e := got[0]; e.Action != "payments."+action || e.Actor != "service:"+actor || e.Subject != subject || e.Request != request ||
			e.Merchant != f.merchant || e.IP != "" {
			t.Fatalf("%s: %+v", what, e)
		}
		want, _ := json.Marshal(details)
		if have, _ := json.Marshal(got[0].Details); string(have) != string(want) {
			t.Fatalf("%s: details %s, want %s", what, have, want)
		}
	}
	post := func(service, path string, status int, body map[string]any) string {
		t.Helper()
		r := f.do(service, "POST", base+"/"+path, body, map[string]string{"X-Correlation-Id": correlation, "X-Client-Ip": "203.0.113.9"})
		if r.status != status {
			t.Fatalf("%s: %d %v, want %d", path, r.status, r.body, status)
		}
		return r.str("id")
	}

	// Created, paid and linked to its order: a shopper's acts and payments' own work.
	id, _, orderID := f.paid(true)
	check("a checkout", "", "", "", "", nil)

	source := uuid.NewString()
	capture := map[string]any{"source_id": source, "attempt": 1, "amount_minor": "4000", "currency": "BDT", "order_id": orderID, "final": false}
	captured := map[string]any{"payment_intent_id": id, "order_id": orderID, "source_id": source, "attempt": 1, "amount_minor": "4000", "currency": "BDT", "final": false}
	first := post("orders", id+"/captures", 202, capture)
	check("a capture", "capture.requested", "orders", "capture:"+first, correlation, captured)
	post("orders", id+"/captures", 202, capture)
	check("a repeated capture", "", "", "", "", nil)
	capture["amount_minor"] = "4001"
	post("orders", id+"/captures", 409, capture)
	check("a reused source", "", "", "", "", nil)
	capture["amount_minor"] = "4000"
	f.stripe.fault("capture", declined)
	f.tick()
	capture["attempt"], captured["attempt"] = 2, 2
	second := post("orders", id+"/captures", 202, capture)
	check("a second attempt", "capture.requested", "orders", "capture:"+second, correlation, captured)
	f.tick()
	check("the provider's answer", "", "", "", "", nil)

	refund := map[string]any{"source_id": source, "attempt": 1, "amount_minor": "1000", "currency": "BDT", "order_id": orderID, "reason_code": "missing_refund"}
	refunded := map[string]any{"payment_intent_id": id, "order_id": orderID, "source_id": source, "attempt": 1, "amount_minor": "1000", "currency": "BDT", "reason_code": "missing_refund"}
	r := post("exceptions", id+"/refunds", 202, refund)
	check("a refund", "refund.requested", "exceptions", "refund:"+r, correlation, refunded)
	post("exceptions", id+"/refunds", 202, refund)
	check("a repeated refund", "", "", "", "", nil)
	refund["source_id"], refund["amount_minor"] = uuid.NewString(), "9000"
	post("exceptions", id+"/refunds", 422, refund)
	refund["amount_minor"], refund["reason_code"] = "1000", "Jane asked for it"
	post("exceptions", id+"/refunds", 400, refund)
	post("support", id+"/refunds", 403, refund)
	check("a refused refund", "", "", "", "", nil)

	// The same three as commands.
	ctx := context.Background()
	command := commands.Command{ID: uuid.NewString(), TenantID: f.tenant, CorrelationID: uuid.NewString(), Type: commands.TypeRefund,
		Ask: payments.Ask{Requester: "orders", MerchantID: f.merchant, IntentID: id, SourceID: source, Attempt: 1, Amount: 500, Currency: "BDT", Reason: "return"}}
	handle := func(c commands.Command) {
		t.Helper()
		if err := commands.Handle(ctx, f.svc, c); err != nil {
			t.Fatal(err)
		}
	}
	handle(command)
	refunded["amount_minor"], refunded["reason_code"] = "500", "return"
	check("a refund command", "refund.requested", "orders", "refund:"+value[string](f, `SELECT id::text FROM refunds WHERE source_id = $1 AND requester = 'orders'`, source), command.CorrelationID, refunded)
	handle(command)
	check("a redelivered command", "", "", "", "", nil)
	command.ID, command.Ask.SourceID, command.Ask.Amount = uuid.NewString(), uuid.NewString(), 90000
	handle(command)
	check("a refused command", "", "", "", "", nil)
	command.ID, command.Type, command.Ask.Amount = uuid.NewString(), commands.TypeCapture, 1000
	command.Ask.Reason = ""
	handle(command)
	captured["source_id"], captured["attempt"], captured["amount_minor"] = command.Ask.SourceID, 1, "1000"
	check("a capture command", "capture.requested", "orders", "capture:"+f.one("captures", command.Ask.SourceID, "id"), command.CorrelationID, captured)
	f.tick()

	void := map[string]any{"reason_code": "order_cancelled", "order_id": orderID}
	voided := map[string]any{"order_id": orderID, "reason_code": "order_cancelled", "authorised_minor": "10000", "captured_minor": "5000", "currency": "BDT"}
	post("orders", id+"/void", 409, map[string]any{"reason_code": "order_cancelled", "order_id": uuid.NewString()})
	check("a refused void", "", "", "", "", nil)
	post("orders", id+"/void", 202, void)
	check("a void", "payment_intent.void_requested", "orders", "payment_intent:"+id, correlation, voided)
	post("orders", id+"/void", 202, void)
	check("a repeated void", "", "", "", "", nil)
	f.tick()
	post("orders", id+"/void", 409, void)

	// Cancelled by the checkout, and refunded by payments itself (S9).
	orphan, _, _ := f.paid(false)
	f.cancel(orphan)
	f.tick()
	check("a checkout's cancel", "", "", "", "", nil)

	command = commands.Command{ID: uuid.NewString(), TenantID: f.tenant, CorrelationID: uuid.NewString(), Type: commands.TypeVoid}
	command.Ask = payments.Ask{Requester: "orders", MerchantID: f.merchant, Reason: "order_cancelled"}
	command.Ask.IntentID, _, command.Ask.OrderID = f.paid(true)
	handle(command)
	voided["order_id"], voided["captured_minor"] = command.Ask.OrderID, "0"
	check("a void command", "payment_intent.void_requested", "orders", "payment_intent:"+command.Ask.IntentID, command.CorrelationID, voided)

	// What cannot be recorded is not asked of the provider either.
	last, _, order := f.paid(true)
	post("orders", last+"/captures", 202, map[string]any{"source_id": uuid.NewString(), "attempt": 1, "amount_minor": "4000", "currency": "BDT", "final": false})
	f.tick()
	seen++
	name := "refuse_" + strings.ReplaceAll(f.tenant, "-", "")
	f.exec(`CREATE FUNCTION ` + name + `() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$`)
	f.exec(`CREATE TRIGGER ` + name + ` BEFORE INSERT ON outbox_events FOR EACH ROW
		WHEN (NEW.topic = 'platform.audit.v1' AND NEW.tenant_id = '` + f.tenant + `') EXECUTE FUNCTION ` + name + `()`)
	t.Cleanup(func() { f.exec(`DROP FUNCTION ` + name + `() CASCADE`) })
	refund["source_id"], refund["reason_code"], refund["order_id"] = uuid.NewString(), "return", order
	post("orders", last+"/refunds", 503, refund)
	capture["source_id"], capture["attempt"], capture["order_id"] = refund["source_id"], 1, order
	post("orders", last+"/captures", 503, capture)
	void["order_id"] = order
	post("orders", last+"/void", 503, void)
	command.ID, command.Ask.IntentID, command.Ask.OrderID = uuid.NewString(), last, order
	if err := commands.Handle(ctx, f.svc, command); err == nil {
		t.Fatal("a command whose entry was refused counts as done")
	}
	if n := value[int64](f, `SELECT (SELECT count(*) FROM refunds WHERE source_id = $1) + (SELECT count(*) FROM captures WHERE source_id = $1)
		+ (SELECT count(*) FROM payment_intents WHERE id = $2 AND cancel_requested_at IS NOT NULL)`, refund["source_id"], last); n != 0 {
		t.Fatalf("%d requests stand without their audit entry", n)
	}
	check("a write that was rolled back", "", "", "", "", nil)
}
