//go:build integration

package integration

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/importer"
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

// Every write leaves exactly one entry, with where it left the import; reads and dry runs leave none (WF-15).
func TestEveryWriteLeavesOneAuditEntry(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	f.writer.CorrelationID, f.writer.ClientIP = uuid.NewString(), "203.0.113.9"
	seen := 0
	one := func(action, subject, merchant string) entry {
		t.Helper()
		got := f.audited(t, seen)
		if len(got) != 1 {
			t.Fatalf("%s: %d entries, want 1: %+v", action, len(got), got)
		}
		seen++
		e := got[0]
		if e.Action != action || e.Subject != subject || e.Merchant != merchant || e.Actor != "user:"+f.writer.ID ||
			e.IP != "203.0.113.9" || e.Request != f.writer.CorrelationID {
			t.Fatalf("%s: %+v", action, e)
		}
		return e
	}
	none := func(what string) {
		t.Helper()
		if got := f.audited(t, seen); len(got) != 0 {
			t.Fatalf("%s was recorded: %+v", what, got)
		}
	}
	good := txnHeader + row("a1", "2026-12-01T10:00:00Z", "capture", "1.00", "")

	if _, err := f.svc.Upload(ctx, f.writer, importer.UploadRequest{AccountID: f.account, ProfileID: txnProfile, DryRun: true,
		Body: strings.NewReader(good)}); err != nil {
		t.Fatal(err)
	}
	none("a dry run")
	if _, err := f.svc.Upload(ctx, f.reader, importer.UploadRequest{AccountID: f.account, ProfileID: txnProfile,
		Body: strings.NewReader(good)}); !errors.Is(err, importer.ErrForbidden) {
		t.Fatal(err)
	}
	none("a refused upload")
	imp := f.upload(t, f.writer, good).Import
	sum := sha256.Sum256([]byte(good))
	if e := one("ingestion.import.uploaded", "import:"+imp.ID, f.merchant); e.Details["file_sha256"] != hex.EncodeToString(sum[:]) || e.Details["file_name"] != nil {
		t.Fatalf("%+v", e)
	}
	dup := f.upload(t, f.writer, good).Import
	if e := one("ingestion.import.uploaded", "import:"+dup.ID, f.merchant); e.Details["status"] != "rejected_duplicate" {
		t.Fatalf("%+v", e)
	}

	bad := func(id string) string {
		return txnHeader + row(id, "2026-12-01T10:00:00Z", "capture", "1.00", "") + row(id+"x", "2026-12-01T10:00:00Z", "mystery", "1.00", "")
	}
	waiting := f.upload(t, f.writer, bad("b1")).Import
	one("ingestion.import.uploaded", "import:"+waiting.ID, f.merchant)
	if _, err := f.svc.Confirm(ctx, f.writer, waiting.ID, uuid.NewString()); err != nil {
		t.Fatal(err)
	}
	if e := one("ingestion.import.confirmed", "import:"+waiting.ID, f.merchant); e.Details["status"] != "committed" || e.Details["errors"] != 1.0 {
		t.Fatalf("%+v", e)
	}
	if _, err := f.svc.Confirm(ctx, f.writer, waiting.ID, uuid.NewString()); err == nil {
		t.Fatal("confirmed twice")
	}
	none("a second confirmation")

	// The same file waits twice; both are confirmed, and the second turns out to be a duplicate.
	left, right := f.upload(t, f.writer, bad("e1")).Import, f.upload(t, f.writer, bad("e1")).Import
	if got := f.audited(t, seen); len(got) != 2 {
		t.Fatalf("%+v", got)
	}
	seen += 2
	statuses := map[string]int{}
	for _, id := range []string{left.ID, right.ID} {
		if _, err := f.svc.Confirm(ctx, f.writer, id, uuid.NewString()); err != nil {
			t.Fatal(err)
		}
		status, _ := one("ingestion.import.confirmed", "import:"+id, f.merchant).Details["status"].(string)
		statuses[status]++
	}
	if statuses["committed"] != 1 || statuses["rejected_duplicate"] != 1 {
		t.Fatalf("%v", statuses)
	}
	unwanted := f.upload(t, f.writer, bad("c1")).Import
	one("ingestion.import.uploaded", "import:"+unwanted.ID, f.merchant)
	if _, err := f.svc.Reject(ctx, f.writer, unwanted.ID, uuid.NewString()); err != nil {
		t.Fatal(err)
	}
	one("ingestion.import.rejected", "import:"+unwanted.ID, f.merchant)

	// Over HTTP the address and the request are the gateway's to say.
	last := f.upload(t, f.writer, bad("g1")).Import
	one("ingestion.import.uploaded", "import:"+last.ID, f.merchant)
	req := httptest.NewRequest(http.MethodPost, "/v1/imports/"+last.ID+"/reject", nil)
	for k, v := range map[string]string{"X-Gateway-Token": "gw", "X-Tenant-Id": f.tenant, "X-Principal-Type": "user", "X-Principal-Id": f.writer.ID,
		"X-Correlation-Id": f.writer.CorrelationID, "X-Client-Ip": f.writer.ClientIP} {
		req.Header.Set(k, v)
	}
	res := httptest.NewRecorder()
	(&httpapi.API{Service: f.svc, GatewayToken: "gw", Log: slog.Default()}).Handler().ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("%d %s", res.Code, res.Body)
	}
	one("ingestion.import.rejected", "import:"+last.ID, f.merchant)

	// An import whose request died before it was processed, tried again: the entry says where it ended this time.
	for _, body := range []string{bad("d1"), "id,amount\n1,2\n"} {
		left := f.upload(t, f.writer, body).Import
		one("ingestion.import.uploaded", "import:"+left.ID, f.merchant)
		exec(t, f.admin, `DELETE FROM import_errors WHERE import_id = $1`, left.ID)
		exec(t, f.admin, `UPDATE imports SET status = 'received', failure_code = NULL WHERE id = $1`, left.ID)
		if _, err := f.svc.Retry(ctx, f.writer, left.ID, uuid.NewString()); err != nil {
			t.Fatal(err)
		}
		if e := one("ingestion.import.retried", "import:"+left.ID, f.merchant); e.Details["status"] != left.Status {
			t.Fatalf("%+v, want %s", e, left.Status)
		}
	}

	// Profiles are the tenant's: they need a tenant-wide role, and their entries name no merchant.
	exec(t, f.admin, `INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, source_version, source_event_id)
		VALUES ($1, uuidv7(), 'user', $2, 'integrator', 1, uuidv7())`, f.tenant, f.writer.ID)
	builtIn, err := f.svc.ListProfiles(ctx, f.writer)
	if err != nil || len(builtIn) == 0 {
		t.Fatal(err)
	}
	def := builtIn[0].Definition
	p, err := f.svc.CreateProfile(ctx, f.writer, "my-bank", "my_bank", def)
	if err != nil {
		t.Fatal(err)
	}
	one("ingestion.csv_profile.created", "csv_profile:"+p.ProfileID, "")
	if _, err := f.svc.AddProfileVersion(ctx, f.writer, p.ProfileID, def); err != nil {
		t.Fatal(err)
	}
	if e := one("ingestion.csv_profile.version_added", "csv_profile:"+p.ProfileID, ""); e.Details["version"] != 2.0 {
		t.Fatalf("%+v", e)
	}

	// What cannot be recorded does not happen.
	stays := f.upload(t, f.writer, bad("h1")).Import
	f.refuseAudit(t)
	if _, err := f.svc.Confirm(ctx, f.writer, stays.ID, uuid.NewString()); err == nil {
		t.Fatal("an import was confirmed without its audit entry")
	}
	if _, err := f.svc.Reject(ctx, f.writer, stays.ID, uuid.NewString()); err == nil {
		t.Fatal("an import was rejected without its audit entry")
	}
	if n := count(t, f.admin, `SELECT count(*) FROM imports WHERE id = $1 AND status = 'awaiting_confirmation'`, stays.ID); n != 1 {
		t.Fatal("the import moved without its audit entry")
	}
	if n := count(t, f.admin, `SELECT count(*) FROM provider_transactions WHERE import_id = $1`, stays.ID); n != 0 {
		t.Fatalf("%d records without an audit entry", n)
	}
	if _, err := f.svc.CreateProfile(ctx, f.writer, "another", "my_bank", def); err == nil {
		t.Fatal("a profile was created without its audit entry")
	}
	if n := count(t, f.admin, `SELECT count(*) FROM csv_profiles WHERE tenant_id = $1`, f.tenant); n != 1 {
		t.Fatalf("%d profiles", n)
	}
}
