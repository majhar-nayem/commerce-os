//go:build integration

package integration

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/runner"
)

// entry is one audit request as the outbox holds it.
type entry struct {
	Action, Actor, Subject, IP, Request, Merchant string
	Details                                       map[string]any
}

// audited reads the tenant's audit requests after the first skip ones.
func (f fixture) audited(t *testing.T, skip int) []entry {
	t.Helper()
	rows, err := f.admin.Query(context.Background(), `SELECT payload FROM outbox_events
		WHERE tenant_id = $1 AND topic = 'platform.audit.v1' AND partition_key = $1::text ORDER BY id OFFSET $2`, f.tenant, skip)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []entry
	for rows.Next() {
		var raw []byte
		var env eventsv1.Envelope
		var rec platformv1.AuditRecorded
		if err := errors.Join(rows.Scan(&raw), proto.Unmarshal(raw, &env), proto.Unmarshal(env.Data, &rec)); err != nil {
			t.Fatal(err)
		}
		e := entry{Action: rec.Action, Actor: rec.ActorType + ":" + rec.ActorId, Subject: rec.SubjectType + ":" + rec.SubjectId,
			IP: rec.ClientIp, Request: rec.RequestId, Merchant: env.MerchantId}
		if err := json.Unmarshal([]byte(rec.DetailsJson), &e.Details); err != nil {
			t.Fatal(err)
		}
		out = append(out, e)
	}
	if rows.Err() != nil {
		t.Fatal(rows.Err())
	}
	return out
}

// refuseAudit makes the database refuse this tenant's audit entries.
func (f fixture) refuseAudit(t *testing.T) {
	t.Helper()
	name := "refuse_" + strings.ReplaceAll(f.tenant, "-", "")
	exec(t, f.admin, `CREATE FUNCTION `+name+`() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$`)
	exec(t, f.admin, `CREATE TRIGGER `+name+` BEFORE INSERT ON outbox_events FOR EACH ROW
		WHEN (NEW.topic = 'platform.audit.v1' AND NEW.tenant_id = '`+f.tenant+`') EXECUTE FUNCTION `+name+`()`)
	t.Cleanup(func() { exec(t, f.admin, `DROP FUNCTION `+name+`() CASCADE`) })
}

// Every write of the API leaves exactly one entry, and a refused or repeated one leaves none (WF-15).
func TestEveryWriteLeavesOneAuditEntry(t *testing.T) {
	f := setup(t)
	api := (&httpapi.API{Service: f.svc, GatewayToken: gatewayToken, Log: slog.Default()}).Handler()
	correlation := uuid.NewString()
	seen := 0
	post := func(p runner.Principal, path string, body any, want int, action, subject string) (map[string]any, entry) {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(string(raw)))
		for k, v := range map[string]string{"X-Gateway-Token": gatewayToken, "X-Tenant-Id": p.TenantID, "X-Principal-Type": p.Type,
			"X-Principal-Id": p.ID, "X-Correlation-Id": correlation, "X-Client-Ip": "203.0.113.9"} {
			req.Header.Set(k, v)
		}
		res := httptest.NewRecorder()
		api.ServeHTTP(res, req)
		if res.Code != want {
			t.Fatalf("%s: %d %s, want %d", path, res.Code, res.Body, want)
		}
		var reply map[string]any
		_ = json.Unmarshal(res.Body.Bytes(), &reply)
		got := f.audited(t, seen)
		if action == "" {
			if len(got) != 0 {
				t.Fatalf("%s: a refused or repeated request was recorded: %+v", path, got)
			}
			return reply, entry{}
		}
		if len(got) != 1 {
			t.Fatalf("%s: %d entries, want 1", path, len(got))
		}
		seen++
		e := got[0]
		if subject == "" {
			subject, _ = reply["id"].(string)
		}
		if e.Action != action || e.Actor != p.Type+":"+p.ID || !strings.HasSuffix(e.Subject, ":"+subject) || e.IP != "203.0.113.9" ||
			e.Request != correlation || e.Merchant != f.merchant {
			t.Fatalf("%s: %+v", path, e)
		}
		return reply, e
	}

	scopeBody := map[string]any{"merchant_id": f.merchant, "name": "main", "account_ids": []string{f.shop, f.psp, f.bank}}
	post(f.viewer, "/v1/scopes", scopeBody, 403, "", "")
	sc, _ := post(f.owner, "/v1/scopes", scopeBody, 201, "recon.scope.created", "")
	scope := sc["id"].(string)
	post(f.reconciler, "/v1/scopes/"+scope+"/runs", nil, 409, "", "") // no rules yet
	if n := count(t, f.admin, `SELECT count(*) FROM scopes WHERE id = $1 AND rerun_requested_at IS NOT NULL`, scope); n != 0 {
		t.Fatal("a refused request left a mark")
	}
	v, _ := post(f.author, "/v1/scopes/"+scope+"/rule-sets", map[string]any{"name": "starter", "definition": json.RawMessage(rules)}, 201,
		"recon.rule_set_version.drafted", "")
	version := v["id"].(string)
	post(f.bot, "/v1/rule-set-versions/"+version+"/activate", nil, 403, "", "")
	if _, e := post(f.author, "/v1/rule-set-versions/"+version+"/activate", nil, 200, "recon.rule_set_version.activated", version); e.Details["scope_id"] != scope || e.Details["previous_version_id"] != nil {
		t.Fatalf("%+v", e)
	}
	v, _ = post(f.author, "/v1/scopes/"+scope+"/rule-sets", map[string]any{"name": "starter", "definition": json.RawMessage(rules)}, 201,
		"recon.rule_set_version.drafted", "")
	if _, e := post(f.author, "/v1/rule-set-versions/"+v["id"].(string)+"/activate", nil, 200, "recon.rule_set_version.activated", v["id"].(string)); e.Details["previous_version_id"] != version {
		t.Fatalf("%+v, want the version it replaced", e)
	}
	_, e := post(f.reconciler, "/v1/scopes/"+scope+"/runs", nil, 202, "recon.run.requested", scope)
	run := e.Details["run_id"].(string)
	if e.Details["outcome"] != "updated" { // the activation's run was still waiting
		t.Fatalf("%+v", e)
	}
	exec(t, f.admin, `UPDATE reconciliation_runs SET status = 'running', lease_owner = 'elsewhere', lease_expires_at = now() + interval '1 hour',
		fencing_token = nextval('fencing_token_seq') WHERE id = $1`, run)
	if _, e := post(f.reconciler, "/v1/scopes/"+scope+"/runs", nil, 202, "recon.run.requested", scope); e.Details["outcome"] != "deferred" || e.Details["run_id"] != run {
		t.Fatalf("%+v", e)
	}
	post(f.reconciler, "/v1/runs/"+run+"/cancel", nil, 204, "recon.run.cancelled", run)
	post(f.reconciler, "/v1/runs/"+run+"/cancel", nil, 409, "", "")

	a, b, resolution := uuid.NewString(), uuid.NewString(), uuid.NewString()
	note := "the shop confirmed it by phone"
	directive := map[string]any{"kind": "force_match", "subjects": []string{a, b}, "justification": note, "resolution_id": resolution}
	post(f.reconciler, "/v1/scopes/"+scope+"/directives", directive, 403, "", "")
	d, e := post(f.approver, "/v1/scopes/"+scope+"/directives", directive, 201, "recon.directive.recorded", "")
	if e.Details["kind"] != "force_match" || e.Details["resolution_id"] != resolution || len(e.Details["record_ids"].([]any)) != 2 {
		t.Fatalf("%+v", e)
	}
	if raw, _ := json.Marshal(e.Details); strings.Contains(string(raw), "phone") {
		t.Fatalf("what a person wrote went into the log: %s", raw)
	}
	post(f.approver, "/v1/scopes/"+scope+"/directives", directive, 200, "", "") // a replay
	revoke := map[string]any{"kind": "revoke", "justification": "matched the wrong pair", "revokes_directive_id": d["id"]}
	if _, e := post(f.approver, "/v1/scopes/"+scope+"/directives", revoke, 201, "recon.directive.revoked", d["id"].(string)); e.Details["resolution_id"] != resolution {
		t.Fatalf("%+v", e)
	}
	post(f.approver, "/v1/scopes/"+scope+"/directives", revoke, 200, "", "")

	// What cannot be recorded does not happen.
	f.refuseAudit(t)
	before := count(t, f.admin, `SELECT count(*) FROM scopes WHERE tenant_id = $1`, f.tenant)
	scopeBody["name"] = "second"
	post(f.owner, "/v1/scopes", scopeBody, 500, "", "")
	if after := count(t, f.admin, `SELECT count(*) FROM scopes WHERE tenant_id = $1`, f.tenant); after != before {
		t.Fatal("a scope was created without its audit entry")
	}
	delete(directive, "resolution_id")
	post(f.approver, "/v1/scopes/"+scope+"/directives", directive, 500, "", "")
	if n := count(t, f.admin, `SELECT count(*) FROM manual_directives WHERE scope_id = $1`, scope); n != 2 {
		t.Fatalf("%d directives: one was recorded without its audit entry", n)
	}
	waiting := count(t, f.admin, `SELECT count(*) FROM reconciliation_runs WHERE scope_id = $1 AND status = 'requested'`, scope)
	next := ""
	if err := f.admin.QueryRow(context.Background(), `SELECT id::text FROM reconciliation_runs WHERE scope_id = $1 AND status = 'requested'`, scope).Scan(&next); err != nil {
		t.Fatal(err)
	}
	post(f.reconciler, "/v1/runs/"+next+"/cancel", nil, 500, "", "")
	if n := count(t, f.admin, `SELECT count(*) FROM reconciliation_runs WHERE scope_id = $1 AND status = 'requested'`, scope); n != waiting {
		t.Fatal("a run was cancelled without its audit entry")
	}
}
