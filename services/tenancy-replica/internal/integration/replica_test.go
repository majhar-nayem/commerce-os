//go:build integration

// Package integration runs the replica against a real PostgreSQL 18 with the shared migrations and an
// in-process Kafka broker (kfake), through the real client, consumer group and offset commits.
package integration

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kfake"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	"github.com/majhar-nayem/commerce-os/services/tenancy-replica/internal/replica"
)

const (
	settings = "commerceos.platform.tenant.settings_changed.v1"
	merchant = "commerceos.platform.merchant.changed.v1"
	account  = "commerceos.platform.provider_account.changed.v1"
	binding  = "commerceos.platform.role_binding.changed.v1"
)

type logs struct {
	t  *testing.T
	mu sync.Mutex
	b  strings.Builder
}

func (l *logs) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.b.Write(b)
	return len(b), nil
}

func (l *logs) count(s string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Count(l.b.String(), s)
}

type fixture struct {
	t                *testing.T
	admin, db        *pgxpool.Pool
	brokers          []string
	cluster          *kfake.Cluster
	producer         *kgo.Client
	service          string
	logs             *logs
	tenant, merchant string
}

// wrongRole makes new connections fail the way a missing role does (SQLSTATE 22023, a "data" code).
var wrongRole atomic.Bool

func pool(t *testing.T, key, role string) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(os.Getenv(key))
	if err != nil {
		t.Fatal(err)
	}
	cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		as := role
		if wrongRole.Load() && role == "svc_maintenance" {
			as = "no_such_role"
		}
		_, err := c.Exec(ctx, "SET ROLE "+as)
		return err
	}
	p, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p
}

func setup(t *testing.T) *fixture {
	t.Helper()
	cluster, err := kfake.NewCluster(kfake.NumBrokers(1), kfake.SeedTopics(4, replica.Topic))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(cluster.Close)
	producer, err := kgo.NewClient(kgo.SeedBrokers(cluster.ListenAddrs()...))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(producer.Close)
	admin := pool(t, "REPLICA_TEST_ADMIN_URL", "postgres")
	// Every test has its own broker, so the position of the one before means nothing.
	if _, err := admin.Exec(context.Background(), `TRUNCATE replica_positions`); err != nil {
		t.Fatal(err)
	}
	return &fixture{t: t, admin: admin, db: pool(t, "REPLICA_TEST_MAINT_URL", "svc_maintenance"),
		cluster: cluster, brokers: cluster.ListenAddrs(), producer: producer, service: "orders", logs: &logs{t: t},
		tenant: uuid.NewString(), merchant: uuid.NewString()}
}

// start runs a consumer; the returned function stops it and waits, failing if it hangs.
func (f *fixture) start() (stop func()) {
	f.t.Helper()
	_, _, stop = f.run()
	return stop
}

// run also gives the consumer, and its error once it ended by itself.
func (f *fixture) run(tune ...func(*replica.Consumer)) (c *replica.Consumer, ended <-chan error, stop func()) {
	f.t.Helper()
	c, err := replica.New(f.brokers, f.service, f.db, slog.New(slog.NewTextHandler(f.logs, nil)))
	if err != nil {
		f.t.Fatal(err)
	}
	for _, t := range tune {
		t(c)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done, result := make(chan struct{}), make(chan error, 1)
	go func() {
		defer close(done)
		result <- c.Run(ctx)
	}()
	var once sync.Once
	stop = func() {
		once.Do(func() {
			cancel()
			select {
			case <-done:
			case <-time.After(15 * time.Second):
				f.t.Error("the consumer did not stop")
			}
		})
	}
	f.t.Cleanup(stop)
	return c, result, stop
}

func (f *fixture) record(typ, source, envMerchant string, payload proto.Message) *kgo.Record {
	f.t.Helper()
	data, err := proto.Marshal(payload)
	if err != nil {
		f.t.Fatal(err)
	}
	v, err := proto.Marshal(&eventsv1.Envelope{Id: uuid.NewString(), Type: typ, Source: source, TenantId: f.tenant,
		MerchantId: envMerchant, Data: data})
	if err != nil {
		f.t.Fatal(err)
	}
	return &kgo.Record{Topic: replica.Topic, Key: []byte(f.tenant), Value: v}
}

func (f *fixture) send(rs ...*kgo.Record) {
	f.t.Helper()
	if err := f.producer.ProduceSync(context.Background(), rs...).FirstErr(); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) merchantAt(version int64, status string) *kgo.Record {
	return f.record(merchant, "platform", f.merchant, &platformv1.MerchantChanged{MerchantId: f.merchant, Timezone: "Asia/Dhaka",
		ReportingCurrency: "BDT", ApprovalThresholdMinor: version * 100, Status: status, Version: version})
}

func (f *fixture) bindingAt(id, principal, role, onMerchant string, version int64, revoked bool) *kgo.Record {
	return f.record(binding, "platform", onMerchant, &platformv1.RoleBindingChanged{BindingId: id, PrincipalType: "user",
		PrincipalId: principal, Role: role, MerchantId: onMerchant, Revoked: revoked, Version: version})
}

func (f *fixture) count(sql string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.admin.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f *fixture) eventually(what string, ok func() bool) {
	f.t.Helper()
	for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if ok() {
			return
		}
	}
	f.t.Fatalf("timed out waiting for: %s\n%s", what, f.logs.b.String())
}

// may asks the question every service asks before it acts.
func (f *fixture) may(principal, role string) bool {
	return f.count(`SELECT count(*) FROM replica_role_bindings WHERE tenant_id = $1 AND principal_id = $2 AND role = $3
		AND NOT revoked AND (merchant_id IS NULL OR merchant_id = $4)`, f.tenant, principal, role, f.merchant) > 0
}

func TestReplicatesEveryFact(t *testing.T) {
	f := setup(t)
	acct, grant, admin, person := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	f.send(
		f.record("commerceos.platform.tenant.created.v1", "platform", "", &platformv1.TenantCreated{TenantId: f.tenant, Slug: "demo"}),
		f.record(settings, "platform", "", &platformv1.TenantSettingsChanged{TenantId: f.tenant, Status: "active",
			ToleranceCeilingAbsMinor: 500, ToleranceCeilingBps: 50, Version: 1}),
		f.merchantAt(1, "active"),
		f.record(account, "platform", f.merchant, &platformv1.ProviderAccountChanged{AccountId: acct, MerchantId: f.merchant,
			Provider: "commerceos", AccountKind: "order_source", Status: "active", Version: 1}),
		f.bindingAt(grant, person, "order_manager", f.merchant, 1, false),
		f.bindingAt(admin, person, "admin", "", 1, false),
	)
	f.start() // sent before the group existed: a new service reads from the beginning
	f.eventually("the last binding", func() bool { return f.may(person, "admin") })
	for what, sql := range map[string]string{
		"settings": `SELECT count(*) FROM replica_tenant_settings WHERE tenant_id = $1 AND tolerance_ceiling_abs_minor = 500
			AND tolerance_ceiling_bps = 50 AND status = 'active' AND source_version = 1`,
		"merchant": `SELECT count(*) FROM replica_merchants WHERE tenant_id = $1 AND timezone = 'Asia/Dhaka' AND reporting_currency = 'BDT'
			AND approval_threshold_minor = 100 AND status = 'active'`,
		"account": `SELECT count(*) FROM replica_provider_accounts WHERE tenant_id = $1 AND account_kind = 'order_source'
			AND currency IS NULL AND settlement_tz IS NULL AND status = 'active'`,
		"tenant-wide role": `SELECT count(*) FROM replica_role_bindings WHERE tenant_id = $1 AND role = 'admin' AND merchant_id IS NULL`,
		"merchant role":    `SELECT count(*) FROM replica_role_bindings WHERE tenant_id = $1 AND role = 'order_manager' AND merchant_id IS NOT NULL`,
	} {
		if n := f.count(sql, f.tenant); n != 1 {
			t.Errorf("%s: %d rows, want 1", what, n)
		}
	}
}

func TestKeepsTheHighestVersionInAnyOrder(t *testing.T) {
	f := setup(t)
	id, person := uuid.NewString(), uuid.NewString()
	rs := []*kgo.Record{f.bindingAt(id, person, "admin", f.merchant, 1, false), f.bindingAt(id, person, "admin", f.merchant, 2, true)}
	acct := uuid.NewString()
	for v := range int64(20) {
		status := "active"
		if v == 19 {
			status = "suspended"
		}
		rs = append(rs, f.merchantAt(v+1, status),
			f.record(settings, "platform", "", &platformv1.TenantSettingsChanged{TenantId: f.tenant, Status: "active",
				ToleranceCeilingAbsMinor: v + 1, Version: v + 1}),
			f.record(account, "platform", f.merchant, &platformv1.ProviderAccountChanged{AccountId: acct, MerchantId: f.merchant,
				Provider: fmt.Sprintf("p%d", v+1), AccountKind: "psp", Status: "active", Version: v + 1}))
	}
	rs = append(rs, rs...) // and everything twice
	rand.Shuffle(len(rs), func(i, j int) { rs[i], rs[j] = rs[j], rs[i] })
	// ProduceSync must not see one record twice.
	for i, r := range rs {
		rs[i] = &kgo.Record{Topic: r.Topic, Key: r.Key, Value: r.Value}
	}
	f.start()
	last := uuid.NewString()
	f.send(append(rs, f.bindingAt(last, uuid.NewString(), "viewer", f.merchant, 1, false))...)
	f.eventually("the last record", func() bool { return f.count(`SELECT count(*) FROM replica_role_bindings WHERE id = $1`, last) == 1 })
	if f.may(person, "admin") {
		t.Error("a revoked role came back")
	}
	if n := f.count(`SELECT count(*) FROM replica_merchants WHERE tenant_id = $1 AND source_version = 20 AND status = 'suspended'
		AND approval_threshold_minor = 2000`, f.tenant); n != 1 {
		t.Error("the merchant is not at its last version")
	}
	if n := f.count(`SELECT count(*) FROM replica_tenant_settings WHERE tenant_id = $1 AND source_version = 20
		AND tolerance_ceiling_abs_minor = 20`, f.tenant); n != 1 {
		t.Error("the settings are not at their last version")
	}
	if n := f.count(`SELECT count(*) FROM replica_provider_accounts WHERE id = $1 AND source_version = 20 AND provider = 'p20'`, acct); n != 1 {
		t.Error("the account is not at its last version")
	}
}

func TestARevokedRoleNeverComesBack(t *testing.T) {
	f := setup(t)
	id, person := uuid.NewString(), uuid.NewString()
	f.start()
	f.send(f.bindingAt(id, person, "admin", f.merchant, 1, false))
	f.eventually("the grant", func() bool { return f.may(person, "admin") })
	f.send(f.bindingAt(id, person, "admin", f.merchant, 2, true))
	f.eventually("the revocation", func() bool { return !f.may(person, "admin") })
	again := uuid.NewString()
	f.send(f.bindingAt(id, person, "admin", f.merchant, 3, false), f.bindingAt(again, person, "viewer", f.merchant, 1, false))
	f.eventually("the new grant", func() bool { return f.may(person, "viewer") })
	if f.may(person, "admin") {
		t.Error("a later version revived a revoked binding")
	}
}

func TestSkipsWhatCanNeverApplyAndGoesOn(t *testing.T) {
	f := setup(t)
	person, forged := uuid.NewString(), uuid.NewString()
	lost := &platformv1.RoleBindingChanged{BindingId: uuid.NewString(), PrincipalType: "user", PrincipalId: forged, Role: "admin", Version: 1}
	f.start()
	f.send(
		&kgo.Record{Topic: replica.Topic, Key: []byte(f.tenant), Value: []byte("junk")},
		f.record(binding, "support", "", lost),          // not platform's
		f.record(binding, "platform", f.merchant, lost), // its merchant got lost
		f.bindingAt(uuid.NewString(), person, "viewer", f.merchant, 1, false),
	)
	f.eventually("the good record behind them", func() bool { return f.may(person, "viewer") })
	if n := f.count(`SELECT count(*) FROM replica_role_bindings WHERE principal_id = $1`, forged); n != 0 {
		t.Error("a forged or damaged role was taken")
	}
	if n := f.logs.count("level=ERROR"); n != 3 {
		t.Errorf("%d errors logged, want one for each of the 3 skipped events:\n%s", n, f.logs.b.String())
	}
}

func TestWaitsForTheDatabaseAndLosesNothing(t *testing.T) {
	f := setup(t)
	id, person, last := uuid.NewString(), uuid.NewString(), uuid.NewString()
	stop := f.start()
	f.send(f.bindingAt(id, person, "admin", f.merchant, 1, false))
	f.eventually("the grant", func() bool { return f.may(person, "admin") })

	// Writes fail for a while, as in a failover to a read-only node.
	readOnly := func(on string) {
		if _, err := f.admin.Exec(context.Background(), `ALTER ROLE replica_maint SET default_transaction_read_only = `+on); err != nil {
			t.Fatal(err)
		}
		if _, err := f.admin.Exec(context.Background(), `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'replica_maint'`); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { readOnly("off") })
	readOnly("on")
	f.send(f.bindingAt(id, person, "admin", f.merchant, 2, true), f.bindingAt(last, uuid.NewString(), "viewer", f.merchant, 1, false))
	f.eventually("a retry", func() bool { return f.logs.count("retrying") > 0 })
	if !f.may(person, "admin") {
		t.Fatal("the write did not fail: the test proves nothing")
	}
	stop() // and the process is replaced meanwhile
	readOnly("off")
	f.start()
	f.eventually("the revocation, after a restart", func() bool { return !f.may(person, "admin") })
	f.eventually("the record behind it", func() bool { return f.count(`SELECT count(*) FROM replica_role_bindings WHERE id = $1`, last) == 1 })
}

func TestAnAccountMayArriveBeforeItsMerchant(t *testing.T) {
	f := setup(t)
	acct := uuid.NewString()
	f.send(f.record(account, "platform", f.merchant, &platformv1.ProviderAccountChanged{AccountId: acct, MerchantId: f.merchant,
		Provider: "stripe", AccountKind: "psp", Currency: "BDT", SettlementTz: "Asia/Dhaka", Status: "active", Version: 1}),
		f.merchantAt(1, "active"))
	f.start()
	f.eventually("both, joined", func() bool {
		return f.count(`SELECT count(*) FROM replica_provider_accounts a JOIN replica_merchants m ON m.tenant_id = a.tenant_id
			AND m.id = a.merchant_id WHERE a.id = $1 AND a.currency = 'BDT' AND a.settlement_tz = 'Asia/Dhaka'`, acct) == 1
	})
}

// A backup restored under a running consumer: rows and position go back together, Kafka does not.
func TestARestoredDatabaseGetsItsRevocationsBack(t *testing.T) {
	f := setup(t)
	id, person := uuid.NewString(), uuid.NewString()
	_, ended, _ := f.run()
	f.send(f.bindingAt(id, person, "admin", f.merchant, 1, false))
	f.eventually("the grant", func() bool { return f.may(person, "admin") })
	var partition, next int64
	if err := f.admin.QueryRow(context.Background(), `SELECT partition, next_offset FROM replica_positions`).Scan(&partition, &next); err != nil {
		t.Fatal(err)
	}
	f.send(f.bindingAt(id, person, "admin", f.merchant, 2, true))
	f.eventually("the revocation", func() bool { return !f.may(person, "admin") })

	if _, err := f.admin.Exec(context.Background(), `WITH p AS (UPDATE replica_positions SET next_offset = $2 WHERE partition = $1)
		UPDATE replica_role_bindings SET revoked = false, source_version = 1 WHERE id = $3`, partition, next, id); err != nil {
		t.Fatal(err)
	}
	if !f.may(person, "admin") {
		t.Fatal("the restore did not bring the old role back: the test proves nothing")
	}
	select { // and no new event has to arrive for it to notice
	case err := <-ended:
		if !errors.Is(err, replica.ErrMoved) {
			t.Fatalf("ended with %v, want ErrMoved", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("the consumer did not notice the restore")
	}
	f.start() // the restarted process
	f.eventually("the revocation again", func() bool { return !f.may(person, "admin") })
}

// The write itself refuses to move on from a position the database is not at, with no check in between.
func TestAnEventAfterARestoreIsNotAppliedOverTheGap(t *testing.T) {
	f := setup(t)
	id, person := uuid.NewString(), uuid.NewString()
	_, ended, _ := f.run(func(c *replica.Consumer) { c.CheckEvery = time.Hour })
	f.send(f.bindingAt(id, person, "admin", f.merchant, 1, false), f.bindingAt(id, person, "admin", f.merchant, 2, true))
	f.eventually("both", func() bool { return f.count(`SELECT count(*) FROM replica_positions WHERE next_offset = 2`) == 1 })
	if _, err := f.admin.Exec(context.Background(), `UPDATE replica_positions SET next_offset = 1`); err != nil {
		t.Fatal(err)
	}
	f.send(f.bindingAt(uuid.NewString(), person, "viewer", f.merchant, 1, false))
	select {
	case err := <-ended:
		if !errors.Is(err, replica.ErrMoved) {
			t.Fatalf("ended with %v, want ErrMoved", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the event was written over the gap")
	}
	if f.may(person, "viewer") || f.count(`SELECT count(*) FROM replica_positions WHERE next_offset = 1`) != 1 {
		t.Error("the row or the position moved")
	}
}

// A topic created again starts over, even if it is already longer than the old position.
func TestATopicCreatedAgainIsReadFromItsStart(t *testing.T) {
	f := setup(t)
	id, person := uuid.NewString(), uuid.NewString()
	stop := f.start()
	f.send(f.bindingAt(id, person, "admin", f.merchant, 1, false))
	f.eventually("the grant", func() bool { return f.may(person, "admin") })
	stop()
	adm := kadm.NewClient(f.producer)
	if _, err := adm.DeleteTopics(context.Background(), replica.Topic); err != nil {
		t.Fatal(err)
	}
	if _, err := adm.CreateTopic(context.Background(), 4, 1, nil, replica.Topic); err != nil {
		t.Fatal(err)
	}
	fresh, err := kgo.NewClient(kgo.SeedBrokers(f.brokers...))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(fresh.Close)
	f.producer = fresh
	f.send(f.bindingAt(id, person, "admin", f.merchant, 2, true), f.merchantAt(1, "active"), f.merchantAt(2, "active"))
	f.start()
	f.eventually("the revocation at the very start", func() bool { return !f.may(person, "admin") })
}

// The client cannot follow to a topic created again, so every running instance must end, not only the first.
func TestEveryInstanceEndsWhenTheTopicIsCreatedAgain(t *testing.T) {
	f := setup(t)
	_, one, _ := f.run(func(c *replica.Consumer) { c.CheckEvery = 300 * time.Millisecond })
	f.eventually("the first with partitions", func() bool { return f.logs.count("reading a partition") > 0 })
	alone := f.logs.count("reading a partition")
	// Checks late, so it first takes over the partitions of the one that ended.
	_, two, _ := f.run(func(c *replica.Consumer) { c.CheckEvery = 10 * time.Second })
	f.eventually("the second with partitions", func() bool { return f.logs.count("reading a partition") > alone })
	adm := kadm.NewClient(f.producer)
	if _, err := adm.DeleteTopics(context.Background(), replica.Topic); err != nil {
		t.Fatal(err)
	}
	if _, err := adm.CreateTopic(context.Background(), 4, 1, nil, replica.Topic); err != nil {
		t.Fatal(err)
	}
	for name, ended := range map[string]<-chan error{"first": one, "second": two} {
		select {
		case err := <-ended:
			if !errors.Is(err, replica.ErrMoved) {
				t.Errorf("the %s ended with %v, want ErrMoved", name, err)
			}
		case <-time.After(30 * time.Second):
			t.Errorf("the %s instance did not notice", name)
		}
	}
}

// Broker and database answer, but the group refuses the instance: it reads nothing, so it is not healthy.
func TestNotHealthyOutsideTheGroup(t *testing.T) {
	f := setup(t)
	f.cluster.ControlKey(int16(kmsg.JoinGroup), func(req kmsg.Request) (kmsg.Response, error, bool) {
		f.cluster.KeepControl()
		res := req.ResponseKind().(*kmsg.JoinGroupResponse)
		res.ErrorCode = kerr.GroupAuthorizationFailed.Code
		return res, nil, true
	})
	c, _, _ := f.run(func(c *replica.Consumer) { c.CheckEvery = 50 * time.Millisecond })
	for range 30 {
		if c.Healthy() {
			t.Fatal("healthy without being in the group")
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// A status this database does not know yet: the migration is late, and the event must wait for it.
func TestAnEventTheSchemaRefusesWaitsForTheMigration(t *testing.T) {
	f := setup(t)
	f.start()
	before, after := uuid.NewString(), uuid.NewString()
	f.send(f.merchantAt(1, "active"), f.bindingAt(uuid.NewString(), before, "viewer", f.merchant, 1, false),
		f.merchantAt(2, "frozen"), f.bindingAt(uuid.NewString(), after, "viewer", f.merchant, 1, false))
	f.eventually("the refusal", func() bool { return f.logs.count("23514") > 1 })
	if !f.may(before, "viewer") || f.may(after, "viewer") {
		t.Error("want everything before the refused event applied, and nothing behind it")
	}
	check := func(states string) {
		if _, err := f.admin.Exec(context.Background(), `ALTER TABLE replica_merchants DROP CONSTRAINT replica_merchants_status_check,
			ADD CONSTRAINT replica_merchants_status_check CHECK (status IN (`+states+`)) NOT VALID`); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { check(`'active', 'suspended', 'archived'`) })
	check(`'active', 'suspended', 'archived', 'frozen'`)
	f.eventually("the change", func() bool {
		return f.count(`SELECT count(*) FROM replica_merchants WHERE id = $1 AND status = 'frozen'`, f.merchant) == 1
	})
	f.eventually("the event behind it", func() bool { return f.may(after, "viewer") })
}

// A new service reads the whole history; a commit per event would take minutes for this many.
func TestALongHistoryIsReadInBatches(t *testing.T) {
	f := setup(t)
	const n = 5000
	rs := make([]*kgo.Record, n)
	for i := range rs {
		rs[i] = f.bindingAt(uuid.NewString(), uuid.NewString(), "viewer", f.merchant, 1, false)
	}
	f.send(rs...)
	commits := func() int {
		return f.count(`SELECT xact_commit FROM pg_stat_database WHERE datname = current_database()`)
	}
	start := commits()
	f.start()
	f.eventually("all of them", func() bool {
		return f.count(`SELECT count(*) FROM replica_role_bindings WHERE tenant_id = $1`, f.tenant) == n
	})
	if used := commits() - start; used > n/2 {
		t.Errorf("%d transactions for %d events", used, n)
	}
}

// A connection that fails with a "data" error code must not count as the event being bad.
func TestAConnectionFailureNeverSkipsAnEvent(t *testing.T) {
	f := setup(t)
	id, person := uuid.NewString(), uuid.NewString()
	f.start()
	f.send(f.bindingAt(id, person, "admin", f.merchant, 1, false))
	f.eventually("the grant", func() bool { return f.may(person, "admin") })
	wrongRole.Store(true)
	t.Cleanup(func() { wrongRole.Store(false) })
	f.db.Reset()
	f.send(f.bindingAt(id, person, "admin", f.merchant, 2, true))
	f.eventually("retries", func() bool { return f.logs.count("22023") > 1 })
	wrongRole.Store(false)
	f.eventually("the revocation", func() bool { return !f.may(person, "admin") })
}

func TestTwoInstancesHandOver(t *testing.T) {
	f := setup(t)
	_, first, stop := f.run()
	want := 0
	sendSome := func() {
		var rs []*kgo.Record
		for range 20 {
			f.tenant = uuid.NewString() // spread over the partitions
			rs = append(rs, f.bindingAt(uuid.NewString(), uuid.NewString(), "handover", f.merchant, 1, false))
		}
		f.send(rs...)
		want += len(rs)
	}
	all := func() bool {
		return f.count(`SELECT count(*) FROM replica_role_bindings WHERE role = 'handover' AND merchant_id = $1`, f.merchant) == want
	}
	sendSome()
	f.eventually("the first events", all)
	alone := f.logs.count("reading a partition")
	_, ended, _ := f.run()
	f.eventually("the second instance taking partitions over", func() bool {
		sendSome()
		time.Sleep(100 * time.Millisecond)
		return f.logs.count("reading a partition") > alone
	})
	f.eventually("the events during the handover", all)
	select {
	case err := <-first:
		t.Fatalf("the first instance ended during the handover: %v", err)
	default:
	}
	stop()
	sendSome()
	f.eventually("the events after it", all)
	select {
	case err := <-ended:
		t.Fatalf("the second instance ended: %v", err)
	default:
	}
}

func TestHealthFollowsDatabaseAndBroker(t *testing.T) {
	f := setup(t)
	c, _, _ := f.run(func(c *replica.Consumer) { c.CheckEvery, c.StaleAfter = 100*time.Millisecond, time.Second })
	if c.Healthy() {
		t.Error("healthy before anything was checked")
	}
	f.eventually("the first check", c.Healthy)
	for range 20 { // idle for twice as long as it takes to go stale
		if !c.Healthy() {
			t.Fatalf("an idle consumer is not healthy:\n%s", f.logs.b.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
	wrongRole.Store(true)
	t.Cleanup(func() { wrongRole.Store(false) })
	f.db.Reset()
	f.eventually("noticing the database", func() bool { return !c.Healthy() })
	wrongRole.Store(false)
	f.eventually("recovering", c.Healthy)
	f.cluster.Close()
	f.eventually("noticing the broker", func() bool { return !c.Healthy() })
}

func TestCommitsOffsetsAndEachServiceHasItsOwn(t *testing.T) {
	f := setup(t)
	id := uuid.NewString()
	stop := f.start()
	f.send(f.bindingAt(id, uuid.NewString(), "viewer", f.merchant, 1, false))
	seen := func() bool { return f.count(`SELECT count(*) FROM replica_role_bindings WHERE id = $1`, id) == 1 }
	f.eventually("the binding", seen)
	stop()
	lag, err := kadm.NewClient(f.producer).FetchOffsets(context.Background(), replica.Group(f.service))
	if err != nil {
		t.Fatal(err)
	}
	reported := int64(0)
	lag.Each(func(o kadm.OffsetResponse) { reported += max(o.At, 0) })
	if reported != 1 {
		t.Errorf("the group reports %d events read, want 1", reported)
	}
	// With the row gone, only a consumer that starts from the beginning writes it again.
	if _, err := f.admin.Exec(context.Background(), `DELETE FROM replica_role_bindings WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	stop2 := f.start()
	next := uuid.NewString()
	f.send(f.bindingAt(next, uuid.NewString(), "viewer", f.merchant, 1, false))
	f.eventually("the next binding", func() bool { return f.count(`SELECT count(*) FROM replica_role_bindings WHERE id = $1`, next) == 1 })
	if seen() {
		t.Error("an event behind the position was applied again")
	}
	stop2()
	// Another service has its own database, so no position here, and its own group.
	if _, err := f.admin.Exec(context.Background(), `TRUNCATE replica_positions`); err != nil {
		t.Fatal(err)
	}
	f.service = "inventory"
	f.start()
	f.eventually("another service reading everything", seen)
}
