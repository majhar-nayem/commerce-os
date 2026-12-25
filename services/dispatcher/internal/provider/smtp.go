package provider

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"mime"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"strings"
	"time"
)

// SMTP hands emails to a mail server. SMTP has no idempotency key: when the connection breaks after the
// message was handed over and before the server answered, nobody can say whether it will be delivered.
type SMTP struct {
	Addr               string // host:port
	Username, Password string
	From               string
	Plain              bool // no TLS: a fake server on this machine
	Timeout            time.Duration
	Roots              *x509.CertPool // nil: the system's
}

// Name of the adapter.
func (*SMTP) Name() string { return "smtp" }

// Channel of the adapter.
func (*SMTP) Channel() string { return "email" }

// Idempotent is false, see SMTP.
func (*SMTP) Idempotent() bool { return false }

// Send delivers one email to the server. Until the final dot is written the server cannot have accepted
// the message, so every error before it is a definite one.
func (s *SMTP) Send(ctx context.Context, m Message) (string, error) {
	host, _, err := net.SplitHostPort(s.Addr)
	if err != nil {
		return "", &Refused{Code: "smtp_misconfigured"}
	}
	id := fmt.Sprintf("<%s@%s>", m.ID, s.From[strings.LastIndexByte(s.From, '@')+1:])
	raw, err := s.compose(m, id)
	if err != nil {
		return "", &Refused{Code: "invalid_message", Permanent: true}
	}
	ctx, cancel := context.WithTimeout(ctx, s.Timeout)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", s.Addr)
	if err != nil {
		return "", &Refused{Code: "smtp_unreachable"}
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return "", &Refused{Code: "smtp_unreachable"}
	}
	c, err := smtp.NewClient(conn, host)
	if err != nil {
		return "", &Refused{Code: "smtp_unreachable"}
	}
	defer c.Close()
	if !s.Plain {
		// Never fall back to clear text: the message holds a name and an order.
		if err := c.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12, RootCAs: s.Roots}); err != nil {
			return "", &Refused{Code: "smtp_tls_failed"}
		}
	}
	if s.Username != "" {
		if err := c.Auth(smtp.PlainAuth("", s.Username, s.Password, host)); err != nil {
			return "", &Refused{Code: "smtp_auth_failed"}
		}
	}
	if err := c.Mail(s.From); err != nil {
		return "", refusal(err, "smtp_sender_refused", false)
	}
	if err := c.Rcpt(m.To); err != nil {
		return "", refusal(err, "smtp_recipient_refused", true)
	}
	w, err := c.Data()
	if err != nil {
		return "", refusal(err, "smtp_data_refused", false)
	}
	if _, err := w.Write(raw); err != nil {
		return "", &Refused{Code: "smtp_interrupted"} // no final dot: the server discards it
	}
	if err := w.Close(); err != nil {
		var answer *textproto.Error
		if errors.As(err, &answer) {
			return "", refusal(err, "smtp_message_refused", false)
		}
		return "", errors.New("smtp: no answer after the message was handed over")
	}
	_ = c.Quit() // accepted already; how the goodbye went does not matter
	return id, nil
}

// refusal classes a server's answer: 5xx is final, anything else worth another try. The address is bad
// only when the server says so about the recipient (5.1.x); a 550 can also mean that it dislikes us.
func refusal(err error, code string, recipient bool) *Refused {
	r := &Refused{Code: code}
	var answer *textproto.Error
	if errors.As(err, &answer) {
		r.Code = fmt.Sprintf("%s_%d", code, answer.Code)
		r.Permanent = answer.Code >= 500
		r.BadAddress = recipient && r.Permanent && strings.HasPrefix(answer.Msg, "5.1.")
	}
	return r
}

func (s *SMTP) compose(m Message, id string) ([]byte, error) {
	to, err := mail.ParseAddress(m.To)
	if err != nil || to.Address != m.To || strings.ContainsAny(m.To+m.Subject+id, "\r\n") {
		return nil, errors.New("smtp: malformed message")
	}
	var b bytes.Buffer
	header := func(k, v string) { fmt.Fprintf(&b, "%s: %s\r\n", k, v) }
	header("From", (&mail.Address{Address: s.From}).String())
	header("To", to.String())
	header("Subject", mime.QEncoding.Encode("utf-8", m.Subject))
	header("Date", time.Now().UTC().Format(time.RFC1123Z))
	header("Message-ID", id)
	header("Auto-Submitted", "auto-generated") // no out-of-office answers, please
	header("MIME-Version", "1.0")
	header("Content-Type", "text/html; charset=utf-8")
	header("Content-Transfer-Encoding", "quoted-printable")
	b.WriteString("\r\n")
	q := quotedprintable.NewWriter(&b)
	if _, err := q.Write([]byte(m.Body)); err != nil {
		return nil, err
	}
	if err := q.Close(); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}
