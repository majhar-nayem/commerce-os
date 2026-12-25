// Package webhooks delivers events to merchants' own servers: endpoints with their signing secrets, one
// delivery per endpoint and event, signed attempts with retries, and a guard against being used to reach
// addresses inside our own network (INV-N-1..3).
package webhooks

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
)

// ErrBlocked means a connection was refused because of where it would have gone.
var ErrBlocked = errors.New("webhooks: address not allowed")

// Guard decides where a webhook may connect (INV-N-3). The address is checked when the socket is about to
// connect, after DNS, so a name that resolves to a public address at registration and to a private one
// later is still refused.
type Guard struct {
	// AllowPrivate turns the address and port rules off. Development and test only (config enforces it).
	AllowPrivate bool
}

// Everything IANA lists as not globally reachable, plus the ranges that carry another address inside them:
// a public-looking IPv6 address must not smuggle in a private IPv4 one.
var blocked = prefixes(
	"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
	"192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
	"198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
	"2001::/23",     // protocol assignments, Teredo included
	"2001:db8::/32", // documentation
	"2002::/16",     // 6to4
	"3fff::/20",     // documentation
)

// Global unicast IPv6 is allocated from here only. Loopback, unique-local, link-local, multicast,
// IPv4-mapped, NAT64 (64:ff9b::/96) and discard addresses all lie outside it.
var globalIPv6 = netip.MustParsePrefix("2000::/3")

func prefixes(ss ...string) []netip.Prefix {
	ps := make([]netip.Prefix, len(ss))
	for i, s := range ss {
		ps[i] = netip.MustParsePrefix(s)
	}
	return ps
}

// Public reports whether an address is on the public internet.
func Public(a netip.Addr) bool {
	if !a.IsValid() || a.Zone() != "" {
		return false
	}
	a = a.Unmap()
	if a.Is6() && !globalIPv6.Contains(a) {
		return false
	}
	for _, p := range blocked {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

func portAllowed(port string) bool { return port == "443" || port == "8443" }

// control runs between creating the socket and connecting it. address is the resolved IP and port, so
// there is nothing left to resolve differently afterwards.
func (g Guard) control(_ context.Context, _, address string, _ syscall.RawConn) error {
	if g.AllowPrivate {
		return nil
	}
	ap, err := netip.ParseAddrPort(address)
	if err != nil || !Public(ap.Addr()) || !portAllowed(strconv.Itoa(int(ap.Port()))) {
		return ErrBlocked
	}
	return nil
}

// CheckURL judges a URL at registration, to tell a person about a mistake early. What protects the network
// is control, at every connection.
func (g Guard) CheckURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	switch {
	case err != nil || len(raw) > 2048 || strings.ContainsFunc(raw, func(r rune) bool { return r <= 0x20 || r >= 0x7f }):
		return "", errors.New("url must be a plain ASCII URL of at most 2048 characters")
	case u.Scheme != "https" || u.Hostname() == "" || u.Opaque != "":
		return "", errors.New("url must start with https://")
	case u.User != nil:
		return "", errors.New("url must not hold a user name or password")
	case strings.Contains(raw, "#"):
		return "", errors.New("url must not hold a fragment")
	}
	if g.AllowPrivate {
		return u.String(), nil
	}
	if p := u.Port(); p != "" && !portAllowed(p) {
		return "", errors.New("url may use port 443 or 8443 only")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if ip, err := netip.ParseAddr(host); err == nil {
		if !Public(ip) {
			return "", errors.New("url must name a public address")
		}
		return u.String(), nil
	}
	labels := strings.Split(host, ".")
	last := labels[len(labels)-1]
	// A last label of digits is an IPv4 address in another spelling (127.1, 0x7f.1), never a domain.
	if len(labels) < 2 || last == "" || strings.Trim(last, "0123456789") == "" || strings.HasPrefix(last, "0x") {
		return "", errors.New("url must name a public host")
	}
	switch last {
	case "localhost", "local", "internal", "intranet", "private", "lan", "home", "corp", "svc", "cluster", "test", "example", "invalid", "onion", "arpa":
		return "", errors.New("url must name a public host")
	}
	return u.String(), nil
}

func (g Guard) dialer() *net.Dialer {
	return &net.Dialer{Timeout: dialTimeout, ControlContext: g.control}
}
