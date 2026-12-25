package replica

import (
	"errors"
	"testing"

	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
)

const (
	tenant   = "01940000-0000-7000-8000-000000000001"
	merchant = "01940000-0000-7000-8000-000000000002"
	row      = "01940000-0000-7000-8000-000000000003"
	person   = "01940000-0000-7000-8000-000000000004"
	event    = "01940000-0000-7000-8000-000000000005"
)

func record(t *testing.T, typ, source, envMerchant string, payload proto.Message) []byte {
	t.Helper()
	data, err := proto.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	b, err := proto.Marshal(&eventsv1.Envelope{Id: event, Type: typ, Source: source, TenantId: tenant,
		MerchantId: envMerchant, Data: data})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func binding(edit func(*platformv1.RoleBindingChanged)) *platformv1.RoleBindingChanged {
	b := &platformv1.RoleBindingChanged{BindingId: row, PrincipalType: "user", PrincipalId: person,
		Role: "order_manager", MerchantId: merchant, Version: 1}
	if edit != nil {
		edit(b)
	}
	return b
}

func TestDecodeTakesEveryReplicatedFact(t *testing.T) {
	for typ, c := range map[string]struct {
		merchant, row string
		msg           proto.Message
	}{
		typeSettings: {"", tenant, &platformv1.TenantSettingsChanged{TenantId: tenant, Status: "active", Version: 2}},
		typeMerchant: {merchant, merchant, &platformv1.MerchantChanged{MerchantId: merchant, Version: 2}},
		typeAccount:  {merchant, row, &platformv1.ProviderAccountChanged{AccountId: row, MerchantId: merchant, Version: 2}},
		typeBinding:  {merchant, row, binding(func(b *platformv1.RoleBindingChanged) { b.Version = 2 })},
	} {
		got, ok, err := Decode(record(t, typ, "platform", c.merchant, c.msg))
		if err != nil || !ok || got.RowID != c.row || got.Version != 2 || got.EventID != event {
			t.Errorf("%s: %+v ok=%v err=%v", typ, got, ok, err)
		}
	}
	tenantWide := binding(func(b *platformv1.RoleBindingChanged) { b.MerchantId = "" })
	if _, ok, err := Decode(record(t, typeBinding, "platform", "", tenantWide)); !ok || err != nil {
		t.Errorf("a tenant-wide binding: ok=%v err=%v", ok, err)
	}
}

func TestDecodeIgnoresOtherTypes(t *testing.T) {
	for _, typ := range []string{"commerceos.platform.tenant.created.v1", "commerceos.platform.something.new.v9"} {
		if _, ok, err := Decode(record(t, typ, "platform", "", &platformv1.TenantCreated{})); ok || err != nil {
			t.Errorf("%s: ok=%v err=%v", typ, ok, err)
		}
	}
}

func TestDecodeRefusesWhatCanNeverApply(t *testing.T) {
	edit := func(f func(*platformv1.RoleBindingChanged)) []byte {
		return record(t, typeBinding, "platform", merchant, binding(f))
	}
	for name, b := range map[string][]byte{
		"not an envelope": []byte("\xff\xff"),
		"another source":  record(t, typeBinding, "support", merchant, binding(nil)),
		// The dangerous one: without its merchant, a role would cover the whole tenant.
		"a binding that lost its merchant":  edit(func(b *platformv1.RoleBindingChanged) { b.MerchantId = "" }),
		"an envelope without the merchant":  record(t, typeBinding, "platform", "", binding(nil)),
		"no principal":                      edit(func(b *platformv1.RoleBindingChanged) { b.PrincipalId = "" }),
		"no role":                           edit(func(b *platformv1.RoleBindingChanged) { b.Role = "" }),
		"no version":                        edit(func(b *platformv1.RoleBindingChanged) { b.Version = 0 }),
		"an ID in another form":             edit(func(b *platformv1.RoleBindingChanged) { b.BindingId = "{" + row + "}" }),
		"another tenant's settings":         record(t, typeSettings, "platform", "", &platformv1.TenantSettingsChanged{TenantId: row, Version: 1}),
		"an account without its merchant":   record(t, typeAccount, "platform", "", &platformv1.ProviderAccountChanged{AccountId: row, Version: 1}),
		"a merchant other than announced":   record(t, typeMerchant, "platform", row, &platformv1.MerchantChanged{MerchantId: merchant, Version: 1}),
		"a payload that is not the message": envelopeWith(t, typeBinding, []byte("\xff\xff")),
	} {
		if _, ok, err := Decode(b); ok || !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: ok=%v err=%v, want ErrMalformed", name, ok, err)
		}
	}
}

func envelopeWith(t *testing.T, typ string, data []byte) []byte {
	t.Helper()
	b, err := proto.Marshal(&eventsv1.Envelope{Id: event, Type: typ, Source: "platform", TenantId: tenant, Data: data})
	if err != nil {
		t.Fatal(err)
	}
	return b
}
