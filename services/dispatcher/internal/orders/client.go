// Package orders reads an order and its contact from the orders service when a message is about to be
// sent. The contact is used for that send and not kept (CU-1).
package orders

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
)

// ErrNotFound means orders knows no such order of the merchant.
var ErrNotFound = errors.New("orders: no such order")

// Order is what a message needs of an order.
type Order struct {
	Number     string
	CustomerID string // empty for a guest
	Currency   string
	TotalMinor int64
}

// Contact is who to write to. Personal data: never logged or stored.
type Contact struct {
	Erased      bool
	Email, Name string
}

// Client calls orders' internal API.
type Client struct {
	URL, Token string
	HTTP       *http.Client
}

const maxBody = 1 << 20 // an order with many lines

// Order reads the order.
func (c *Client) Order(ctx context.Context, tenantID, merchantID, id string) (Order, error) {
	var body struct {
		MerchantID  string  `json:"merchant_id"`
		OrderNumber string  `json:"order_number"`
		CustomerID  *string `json:"customer_id"`
		Currency    string  `json:"currency"`
		TotalMinor  string  `json:"total_minor"`
	}
	if err := c.get(ctx, tenantID, merchantID, id, "", &body); err != nil {
		return Order{}, err
	}
	total, err := strconv.ParseInt(body.TotalMinor, 10, 64)
	if err != nil || body.MerchantID != merchantID || body.OrderNumber == "" {
		return Order{}, errors.New("orders: unexpected answer")
	}
	o := Order{Number: body.OrderNumber, Currency: body.Currency, TotalMinor: total}
	if body.CustomerID != nil {
		o.CustomerID = *body.CustomerID
	}
	return o, nil
}

// Contact reads who placed the order, or that they were erased.
func (c *Client) Contact(ctx context.Context, tenantID, merchantID, id string) (Contact, error) {
	var body struct {
		Erased  *bool `json:"erased"`
		Contact *struct {
			Email string `json:"email"`
			Name  string `json:"name"`
		} `json:"contact"`
	}
	if err := c.get(ctx, tenantID, merchantID, id, "/contact", &body); err != nil {
		return Contact{}, err
	}
	switch {
	case body.Erased != nil && *body.Erased:
		return Contact{Erased: true}, nil
	case body.Erased == nil || body.Contact == nil:
		return Contact{}, errors.New("orders: unexpected answer")
	}
	return Contact{Email: body.Contact.Email, Name: body.Contact.Name}, nil
}

func (c *Client) get(ctx context.Context, tenantID, merchantID, id, part string, to any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.URL+"/internal/v1/orders/"+id+part, nil)
	if err != nil {
		return errors.New("orders: malformed request")
	}
	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	req.Header.Set("X-Tenant-Id", tenantID)
	req.Header.Set("X-Merchant-Id", merchantID)
	req.Header.Set("X-Caller-Service", "dispatcher")
	res, err := c.HTTP.Do(req)
	if err != nil {
		return errors.New("orders: unreachable")
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return ErrNotFound
	default:
		return fmt.Errorf("orders: status %d", res.StatusCode)
	}
	// The decoder's error could quote the contact, so it is not passed on.
	if err := json.NewDecoder(io.LimitReader(res.Body, maxBody)).Decode(to); err != nil {
		return errors.New("orders: unexpected answer")
	}
	return nil
}
