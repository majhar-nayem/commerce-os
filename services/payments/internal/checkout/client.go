// Package checkout is the client of checkout's internal API, for saga S9: does an order stand on this
// payment, and the nudge that a payment changed.
package checkout

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/google/uuid"
)

// Order is what checkout knows about a checkout's order.
type Order struct {
	OrderID string // empty: none
	Final   bool   // with no order: none will come any more
}

// Client calls checkout.
type Client struct {
	URL, Token string
	HTTP       *http.Client
}

const timeout = 4 * time.Second

func (c *Client) do(ctx context.Context, method, tenantID, checkoutID, path, correlationID string, out any) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, c.URL+"/internal/v1/checkouts/"+checkoutID+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-Tenant-Id", tenantID)
	req.Header.Set("X-Caller-Service", "payments")
	req.Header.Set("X-Correlation-Id", correlationID)
	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("checkout: unreachable: %w", err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if err != nil {
		return fmt.Errorf("checkout: %w", err)
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("checkout: answered %d", res.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(raw, out)
}

// OrderFor asks whether the checkout has an order. An answer it cannot read, or one about another
// checkout, is an error: money is sent back only on a clear "none, finally".
func (c *Client) OrderFor(ctx context.Context, tenantID, checkoutID, correlationID string) (Order, error) {
	var body struct {
		CheckoutID string  `json:"checkout_id"`
		OrderID    *string `json:"order_id"`
		Final      *bool   `json:"final"`
	}
	if err := c.do(ctx, http.MethodGet, tenantID, checkoutID, "/order", correlationID, &body); err != nil {
		return Order{}, err
	}
	if body.CheckoutID != checkoutID || body.Final == nil {
		return Order{}, fmt.Errorf("checkout: unexpected answer about checkout %s", checkoutID)
	}
	if body.OrderID == nil {
		return Order{Final: *body.Final}, nil
	}
	id, err := uuid.Parse(*body.OrderID)
	if err != nil {
		return Order{}, fmt.Errorf("checkout: the order id is not a UUID")
	}
	return Order{OrderID: id.String(), Final: *body.Final}, nil
}

// PaymentChanged tells checkout to look at its payment now.
func (c *Client) PaymentChanged(ctx context.Context, tenantID, checkoutID, correlationID string) error {
	return c.do(ctx, http.MethodPost, tenantID, checkoutID, "/payment-changed", correlationID, nil)
}
