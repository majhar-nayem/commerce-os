// Package provider sends messages to customers through whoever carries them. Each carrier is an adapter
// behind MessageProvider; the sandbox, which sends nothing, is the default.
package provider

import (
	"context"
	"sync/atomic"
)

// Message is one rendered message to one person. It lives in memory only: neither the address nor the
// text is stored or logged.
type Message struct {
	ID      string // the message's own ID: the idempotency key where the carrier takes one
	To      string
	Subject string // email only
	Body    string // HTML for email, plain text otherwise
}

// Refused is a definite no: the message was not accepted. Every other error of Send leaves it unknown
// whether the message went out, and must not lead to sending it again.
type Refused struct {
	Code string // machine-readable, never the carrier's own text, which can quote the address
	// Permanent means that trying again will not help.
	Permanent bool
	// BadAddress means nobody can be reached at the address.
	BadAddress bool
}

func (e *Refused) Error() string { return "provider refused: " + e.Code }

// MessageProvider carries messages of one channel.
type MessageProvider interface {
	Name() string
	Channel() string // email, sms or push
	// Idempotent says whether sending the same ID twice delivers one message, so an unknown outcome may be
	// settled by sending again.
	Idempotent() bool
	// Send hands the message over and returns the carrier's ID for it.
	Send(ctx context.Context, m Message) (string, error)
}

// Sandbox accepts every email and sends none.
type Sandbox struct{ count atomic.Int64 }

// Name of the sandbox.
func (*Sandbox) Name() string { return "sandbox" }

// Channel of the sandbox.
func (*Sandbox) Channel() string { return "email" }

// Idempotent is true: nothing leaves.
func (*Sandbox) Idempotent() bool { return true }

// Send counts the message and forgets it.
func (s *Sandbox) Send(_ context.Context, m Message) (string, error) {
	s.count.Add(1)
	return "sandbox-" + m.ID, nil
}

// Count is how many messages the sandbox took.
func (s *Sandbox) Count() int64 { return s.count.Load() }
