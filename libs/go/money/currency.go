package money

import (
	_ "embed"
	"encoding/json"
	"fmt"
)

// iso4217.json is a copy of contracts/money/iso4217.json; TestCurrencyTableMatchesContract fails if
// the two differ, so the table can only change through the contract (M1.2).
//
//go:embed iso4217.json
var currencyTableJSON []byte

type currencyTable struct {
	Version    string         `json:"version"`
	Currencies map[string]int `json:"currencies"`
}

var table = mustLoadTable(currencyTableJSON)

func mustLoadTable(raw []byte) currencyTable {
	var t currencyTable
	if err := json.Unmarshal(raw, &t); err != nil {
		panic(fmt.Sprintf("money: embedded currency table: %v", err))
	}
	for code, exp := range t.Currencies {
		if len(code) != 3 || exp < 0 || exp > 4 {
			panic(fmt.Sprintf("money: embedded currency table: bad entry %q=%d", code, exp))
		}
	}
	return t
}

// TableVersion is the version of the currency table in use; records store it with their amounts.
func TableVersion() string { return table.Version }

// Exponent returns the minor-unit exponent of a currency (M1.2), or unknown_currency (M3.6).
// Codes are case-sensitive: "usd" is not a currency.
func Exponent(c Code) (int, error) {
	exp, ok := table.Currencies[string(c)]
	if !ok {
		return 0, fail(ErrUnknownCurrency, "%q", string(c))
	}
	return exp, nil
}
