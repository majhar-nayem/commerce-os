// Package platform reads what a letter about an account needs from the platform service when it is about to
// be sent: the address and the link. Both are used for that send and not kept (CU-1); whoever has the link
// can open the account.
package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

// ErrOver means the link was used, or its time is over, or there never was one: there is nothing to send.
var ErrOver = errors.New("platform: the link is over")

// Letter is what goes into the message and where to. Personal data and a secret: never logged or stored.
type Letter struct {
	Email, ShopName, URL string
	ExpiresAt            time.Time
}

// Client calls platform's internal API.
type Client struct {
	URL, Token string
	HTTP       *http.Client
}

const maxBody = 64 << 10

// Letter reads one link's.
func (c *Client) Letter(ctx context.Context, tenantID, merchantID, linkID string) (Letter, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.URL+"/internal/v1/customer-links/"+linkID, nil)
	if err != nil {
		return Letter{}, errors.New("platform: malformed request")
	}
	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	req.Header.Set("X-Tenant-Id", tenantID)
	req.Header.Set("X-Merchant-Id", merchantID)
	res, err := c.HTTP.Do(req)
	if err != nil {
		return Letter{}, errors.New("platform: unreachable")
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusGone, http.StatusNotFound:
		return Letter{}, ErrOver
	default:
		return Letter{}, fmt.Errorf("platform: status %d", res.StatusCode)
	}
	var body struct {
		Email     string    `json:"email"`
		ShopName  string    `json:"shop_name"`
		URL       string    `json:"url"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	// The decoder's error could quote the letter, so it is not passed on.
	if err := json.NewDecoder(io.LimitReader(res.Body, maxBody)).Decode(&body); err != nil || body.URL == "" || body.ExpiresAt.IsZero() {
		return Letter{}, errors.New("platform: unexpected answer")
	}
	return Letter{Email: body.Email, ShopName: body.ShopName, URL: body.URL, ExpiresAt: body.ExpiresAt}, nil
}
