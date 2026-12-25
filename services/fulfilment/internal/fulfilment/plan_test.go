package fulfilment

import (
	"reflect"
	"testing"
	"time"

	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/clients"
)

func TestAllocate(t *testing.T) {
	line := func(no int, variant string, n int) SeenLine {
		return SeenLine{LineNo: no, VariantID: variant, Quantity: n}
	}
	held := func(item, variant, loc string, n int64) clients.ReservationLine {
		return clients.ReservationLine{StockItemID: item, VariantID: variant, LocationID: loc, Quantity: n}
	}
	type got struct {
		loc, item string
		no, n     int
	}
	for name, c := range map[string]struct {
		ordered  []SeenLine
		reserved []clients.ReservationLine
		want     []got
	}{
		"one line, one location": {[]SeenLine{line(1, "v1", 2)}, []clients.ReservationLine{held("s1", "v1", "A", 2)}, []got{{"A", "s1", 1, 2}}},
		"a line split over two locations": {[]SeenLine{line(1, "v1", 3)},
			[]clients.ReservationLine{held("s2", "v1", "B", 1), held("s1", "v1", "A", 2)}, []got{{"A", "s1", 1, 2}, {"B", "s2", 1, 1}}},
		"two lines of one variant share its stock": {[]SeenLine{line(2, "v1", 1), line(1, "v1", 2)},
			[]clients.ReservationLine{held("s1", "v1", "A", 3)}, []got{{"A", "s1", 1, 2}, {"A", "s1", 2, 1}}},
		"reserved less than ordered": {[]SeenLine{line(1, "v1", 3)}, []clients.ReservationLine{held("s1", "v1", "A", 2)}, nil},
		"reserved more than ordered": {[]SeenLine{line(1, "v1", 1)}, []clients.ReservationLine{held("s1", "v1", "A", 2)}, nil},
		"another variant":            {[]SeenLine{line(1, "v1", 1)}, []clients.ReservationLine{held("s1", "v2", "A", 1)}, nil},
		"nothing at all":             {nil, nil, nil},
	} {
		plans, ok := allocate(c.ordered, c.reserved)
		if ok != (c.want != nil) {
			t.Errorf("%s: ok = %v", name, ok)
			continue
		}
		var all []got
		for _, p := range plans {
			for _, l := range p.lines {
				all = append(all, got{p.location, l.stockItemID, l.OrderLineNo, l.Quantity})
			}
		}
		if ok && !reflect.DeepEqual(all, c.want) {
			t.Errorf("%s: got %v, want %v", name, all, c.want)
		}
	}
}

func TestNextShipmentStep(t *testing.T) {
	for name, c := range map[string]struct {
		p    Shipment
		want step
	}{
		"new":                               {Shipment{Status: labelCreated, LabelStatus: labelPending}, stepLabel},
		"labelled":                          {Shipment{Status: labelCreated, LabelStatus: labelReady}, idle},
		"refused":                           {Shipment{Status: labelCreated, LabelStatus: "refused"}, idle},
		"void before the carrier was asked": {Shipment{Status: labelCreated, LabelStatus: labelPending, VoidRequested: true}, stepVoid},
		"void while a label may exist":      {Shipment{Status: labelCreated, LabelStatus: labelPending, LabelAttempts: 1, VoidRequested: true}, stepLabel},
		"void of a label":                   {Shipment{Status: labelCreated, LabelStatus: labelReady, LabelAttempts: 1, VoidRequested: true}, stepVoid},
		"handover":                          {Shipment{Status: labelCreated, LabelStatus: labelReady, HandoverRequested: true}, stepInventory},
		"handover inventory confirmed":      {Shipment{Status: labelCreated, LabelStatus: labelReady, HandoverRequested: true, InventoryRef: "r"}, stepOrders},
		"shipped":                           {Shipment{Status: shipped, LabelStatus: labelReady, HandoverRequested: true, InventoryRef: "r"}, idle},
		"voided parcels owe nothing to a carrier": {Shipment{Status: voided, LabelStatus: labelReady, VoidRequested: true}, idle},
	} {
		if got := c.p.next(); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
}

func TestNextPickupStep(t *testing.T) {
	for name, c := range map[string]struct {
		p    Pickup
		want step
	}{
		"preparing":                      {Pickup{Status: preparing, PastDeadline: true}, idle},
		"waiting":                        {Pickup{Status: ready}, idle},
		"nobody came":                    {Pickup{Status: ready, PastDeadline: true}, stepExpire},
		"a handover outlives a deadline": {Pickup{Status: ready, PastDeadline: true, HandoverRequested: true}, stepInventory},
		"inventory confirmed":            {Pickup{Status: ready, PastDeadline: true, HandoverRequested: true, InventoryRef: "r"}, stepOrders},
		"collected":                      {Pickup{Status: collected, HandoverRequested: true, InventoryRef: "r"}, idle},
	} {
		if got := c.p.next(); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
}

func TestTargetDoesNotDependOnArrival(t *testing.T) {
	at := func(h int, mapped, reason string) tracked {
		return tracked{mapped, reason, time.Date(2026, 12, 20, h, 0, 0, 0, time.UTC)}
	}
	for name, c := range map[string]struct {
		history        []tracked
		status, reason string
	}{
		"nothing":                       {nil, "", ""},
		"the latest wins":               {[]tracked{at(1, inTransit, ""), at(2, exception, "damaged"), at(3, inTransit, "")}, inTransit, ""},
		"an exception with its reason":  {[]tracked{at(1, inTransit, ""), at(2, exception, "damaged")}, exception, "damaged"},
		"delivered beats what is later": {[]tracked{at(1, delivered, ""), at(2, exception, "late_scan")}, delivered, ""},
		"returned beats what is later":  {[]tracked{at(1, returned, "refused"), at(2, inTransit, "")}, returned, "refused"},
		"delivered beats returned":      {[]tracked{at(1, returned, ""), at(2, delivered, "")}, delivered, ""},
	} {
		permute(c.history, func(h []tracked) {
			if s, r := target(h); s != c.status || r != c.reason {
				t.Errorf("%s: %v gave %q %q, want %q %q", name, h, s, r, c.status, c.reason)
			}
		})
	}
}

func permute(h []tracked, f func([]tracked)) {
	if len(h) < 2 {
		f(h)
		return
	}
	for i := range h {
		rest := append(append([]tracked{}, h[:i]...), h[i+1:]...)
		permute(rest, func(r []tracked) { f(append([]tracked{h[i]}, r...)) })
	}
}

func TestRoute(t *testing.T) {
	for _, c := range []struct {
		from, to string
		want     []string
	}{
		{shipped, inTransit, []string{inTransit}},
		{shipped, delivered, []string{delivered}},
		{shipped, returned, []string{inTransit, returned}},
		{exception, inTransit, []string{inTransit}},
		{exception, returned, []string{returned}},
		{inTransit, inTransit, nil},
		{shipped, "", nil},
		{delivered, exception, nil},
		{returned, inTransit, nil},
		{labelCreated, delivered, nil}, // not handed over yet: the history waits
		{voided, inTransit, nil},
	} {
		if got := route(c.from, c.to); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s to %s: %v, want %v", c.from, c.to, got, c.want)
		}
	}
}

func TestStockOfSumsPerItem(t *testing.T) {
	got, err := stockOf([]Line{{Quantity: 2, stockItemID: "b"}, {Quantity: 1, stockItemID: "a"}, {Quantity: 3, stockItemID: "b"}})
	want := []clients.ShipLine{{StockItemID: "a", Quantity: 1}, {StockItemID: "b", Quantity: 5}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("got %v %v, want %v", got, err, want)
	}
	if _, err := stockOf([]Line{{Quantity: 1}}); err == nil {
		t.Error("a line without a stock item must not be shipped")
	}
}
