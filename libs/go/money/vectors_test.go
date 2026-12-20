package money

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"strconv"
	"testing"
)

// The golden vectors shared with the TypeScript and Python implementations (M2.5).
const vectorsPath = "../../../contracts/money/vectors.json"

type amountJSON struct {
	Minor    string `json:"minor"`
	Currency string `json:"currency"`
}

type vectors struct {
	Parse []struct {
		Case, Input, Currency, Minor, Error string
		DecimalMark                         string `json:"decimal_mark"`
		ExcessPrecision                     string `json:"excess_precision"`
	} `json:"parse"`
	Format []struct{ Minor, Currency, Output string } `json:"format"`
	Add    []struct {
		Case       string
		A, B       amountJSON
		Sum, Error string
	} `json:"add"`
	Allocate []struct {
		Case, Total, Error   string
		Weights, IDs, Shares []string
	} `json:"allocate"`
	Tolerance []struct {
		Case, A, B    string
		AbsoluteMinor *string `json:"absolute_minor"`
		RelativeBps   *string `json:"relative_bps"`
		Within        bool
	} `json:"tolerance"`
	TaxExclusive []struct{ Case, Net, Rate, Tax, Error string } `json:"tax_exclusive"`
	TaxInclusive []struct{ Case, Gross, Rate, Net, Tax string } `json:"tax_inclusive"`
	TaxOrder     []struct {
		Case      string
		Lines     []struct{ ID, Net, Rate string }
		Total     string
		Allocated []string
	} `json:"tax_order"`
	Convert []struct {
		Case         string
		Amount       amountJSON
		Rate, To     string
		Minor, Error string
	} `json:"convert"`
	RefundAllocation []struct {
		Case       string
		Tenders    []struct{ ID, Captured, Refunded string }
		Refund     string
		Allocation []struct{ ID, Amount string }
		Error      string
	} `json:"refund_allocation"`
	JSON []struct {
		Case, JSON, Minor, Currency, Error string
	} `json:"json"`
	JSONEncode []struct{ Minor, Currency, JSON string } `json:"json_encode"`
}

func load(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("decode vectors: %v", err)
	}
	return v
}

func i64(t *testing.T, s string) int64 {
	t.Helper()
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		t.Fatalf("vector value %q: %v", s, err)
	}
	return v
}

func code(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	if err != nil {
		return "unexpected: " + err.Error()
	}
	return ""
}

func wantErr(t *testing.T, err error, want string) {
	t.Helper()
	if code(err) != want {
		t.Fatalf("error = %q, want %q", code(err), want)
	}
}

func TestCurrencyTableMatchesContract(t *testing.T) {
	want, err := os.ReadFile("../../../contracts/money/iso4217.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(want, currencyTableJSON) {
		t.Fatal("libs/go/money/iso4217.json differs from contracts/money/iso4217.json: copy the contract")
	}
}

func TestParse(t *testing.T) {
	for _, c := range load(t).Parse {
		t.Run(c.Case, func(t *testing.T) {
			opts := ParseOptions{ExcessPrecision: ExcessPrecision(c.ExcessPrecision)}
			if c.DecimalMark != "" {
				opts.DecimalMark = c.DecimalMark[0]
			}
			got, err := Parse(c.Input, Code(c.Currency), opts)
			if c.Error != "" {
				wantErr(t, err, c.Error)
				return
			}
			if err != nil || got.Minor != i64(t, c.Minor) {
				t.Fatalf("Parse(%q) = %d, %v; want %s", c.Input, got.Minor, err, c.Minor)
			}
		})
	}
}

func TestFormat(t *testing.T) {
	for _, c := range load(t).Format {
		got := Amount{Minor: i64(t, c.Minor), Currency: Code(c.Currency)}.String()
		if got != c.Output {
			t.Errorf("format %s %s = %q, want %q", c.Minor, c.Currency, got, c.Output)
		}
	}
}

func TestAdd(t *testing.T) {
	for _, c := range load(t).Add {
		t.Run(c.Case, func(t *testing.T) {
			a := Amount{Minor: i64(t, c.A.Minor), Currency: Code(c.A.Currency)}
			b := Amount{Minor: i64(t, c.B.Minor), Currency: Code(c.B.Currency)}
			got, err := a.Add(b)
			if c.Error != "" {
				wantErr(t, err, c.Error)
				return
			}
			if err != nil || got.Minor != i64(t, c.Sum) {
				t.Fatalf("= %d, %v; want %s", got.Minor, err, c.Sum)
			}
		})
	}
}

func TestAllocate(t *testing.T) {
	for _, c := range load(t).Allocate {
		t.Run(c.Case, func(t *testing.T) {
			weights := make([]int64, len(c.Weights))
			for i, w := range c.Weights {
				weights[i] = i64(t, w)
			}
			got, err := Allocate(i64(t, c.Total), weights, c.IDs)
			if c.Error != "" {
				wantErr(t, err, c.Error)
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			for i, s := range c.Shares {
				if got[i] != i64(t, s) {
					t.Fatalf("shares = %v, want %v", got, c.Shares)
				}
			}
		})
	}
}

func TestTolerance(t *testing.T) {
	for _, c := range load(t).Tolerance {
		t.Run(c.Case, func(t *testing.T) {
			var tol Tolerance
			if c.AbsoluteMinor != nil {
				v := i64(t, *c.AbsoluteMinor)
				tol.AbsoluteMinor = &v
			}
			if c.RelativeBps != nil {
				v := i64(t, *c.RelativeBps)
				tol.RelativeBps = &v
			}
			if got := tol.Within(i64(t, c.A), i64(t, c.B)); got != c.Within {
				t.Fatalf("Within = %v, want %v", got, c.Within)
			}
		})
	}
}

func TestTax(t *testing.T) {
	v := load(t)
	for _, c := range v.TaxExclusive {
		t.Run(c.Case, func(t *testing.T) {
			got, err := TaxExclusive(i64(t, c.Net), c.Rate)
			if c.Error != "" {
				wantErr(t, err, c.Error)
				return
			}
			if err != nil || got != i64(t, c.Tax) {
				t.Fatalf("= %d, %v; want %s", got, err, c.Tax)
			}
		})
	}
	for _, c := range v.TaxInclusive {
		t.Run(c.Case, func(t *testing.T) {
			net, tax, err := TaxInclusive(i64(t, c.Gross), c.Rate)
			if err != nil || net != i64(t, c.Net) || tax != i64(t, c.Tax) {
				t.Fatalf("= %d, %d, %v; want %s, %s", net, tax, err, c.Net, c.Tax)
			}
		})
	}
	for _, c := range v.TaxOrder {
		t.Run(c.Case, func(t *testing.T) {
			lines := make([]TaxLine, len(c.Lines))
			for i, l := range c.Lines {
				lines[i] = TaxLine{ID: l.ID, Net: i64(t, l.Net), Rate: l.Rate}
			}
			total, per, err := TaxOrder(lines)
			if err != nil || total != i64(t, c.Total) {
				t.Fatalf("total = %d, %v; want %s", total, err, c.Total)
			}
			for i, a := range c.Allocated {
				if per[i] != i64(t, a) {
					t.Fatalf("allocated = %v, want %v", per, c.Allocated)
				}
			}
		})
	}
}

func TestConvert(t *testing.T) {
	for _, c := range load(t).Convert {
		t.Run(c.Case, func(t *testing.T) {
			in := Amount{Minor: i64(t, c.Amount.Minor), Currency: Code(c.Amount.Currency)}
			got, err := Convert(in, c.Rate, Code(c.To))
			if c.Error != "" {
				wantErr(t, err, c.Error)
				return
			}
			if err != nil || got.Minor != i64(t, c.Minor) || got.Currency != Code(c.To) {
				t.Fatalf("= %v, %v; want %s %s", got, err, c.Minor, c.To)
			}
		})
	}
}

func TestRefundAllocation(t *testing.T) {
	for _, c := range load(t).RefundAllocation {
		t.Run(c.Case, func(t *testing.T) {
			tenders := make([]Tender, len(c.Tenders))
			for i, x := range c.Tenders {
				tenders[i] = Tender{ID: x.ID, Captured: i64(t, x.Captured), Refunded: i64(t, x.Refunded)}
			}
			got, err := AllocateRefund(tenders, i64(t, c.Refund))
			if c.Error != "" {
				wantErr(t, err, c.Error)
				return
			}
			if err != nil || len(got) != len(c.Allocation) {
				t.Fatalf("= %v, %v; want %v", got, err, c.Allocation)
			}
			for i, a := range c.Allocation {
				if got[i].ID != a.ID || got[i].Amount != i64(t, a.Amount) {
					t.Fatalf("= %v, want %v", got, c.Allocation)
				}
			}
		})
	}
}

func TestJSON(t *testing.T) {
	v := load(t)
	for _, c := range v.JSON {
		t.Run(c.Case, func(t *testing.T) {
			var a Amount
			err := json.Unmarshal([]byte(c.JSON), &a)
			if c.Error != "" {
				wantErr(t, err, c.Error)
				return
			}
			if err != nil || a.Minor != i64(t, c.Minor) || a.Currency != Code(c.Currency) {
				t.Fatalf("= %v, %v", a, err)
			}
		})
	}
	for _, c := range v.JSONEncode {
		got, err := json.Marshal(Amount{Minor: i64(t, c.Minor), Currency: Code(c.Currency)})
		if err != nil || string(got) != c.JSON {
			t.Errorf("encode = %s, %v; want %s", got, err, c.JSON)
		}
	}
}
