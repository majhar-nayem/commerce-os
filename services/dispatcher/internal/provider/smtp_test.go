package provider

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeSMTP is a mail server on this machine that delivers nothing. script changes its answers; "drop"
// closes the connection instead.
type fakeSMTP struct {
	addr   string
	cert   *tls.Config // nil: no STARTTLS
	script map[string]string
	mu     sync.Mutex
	mails  []string
	tls    bool
}

func startSMTP(t *testing.T, f *fakeSMTP) *fakeSMTP {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	f.addr = l.Addr().String()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go f.serve(c)
		}
	}()
	return f
}

func (f *fakeSMTP) serve(c net.Conn) {
	defer func() { _ = c.Close() }()
	r := bufio.NewReader(c)
	say := func(s string) { _, _ = fmt.Fprintf(c, "%s\r\n", s) }
	answer := func(step, normal string) bool {
		s, scripted := f.script[step]
		switch {
		case !scripted:
			say(normal)
		case s == "drop":
			return false
		default:
			say(s)
		}
		return true
	}
	say("220 fake")
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		switch verb := strings.ToUpper(strings.Fields(line + " x")[0]); verb {
		case "EHLO":
			if f.cert != nil {
				say("250-fake")
				say("250 STARTTLS")
			} else {
				say("250 fake")
			}
		case "STARTTLS":
			if f.cert == nil {
				say("502 5.5.1 not here")
				continue
			}
			say("220 go")
			tc := tls.Server(c, f.cert)
			if tc.Handshake() != nil {
				return
			}
			c, r = tc, bufio.NewReader(tc)
			f.mu.Lock()
			f.tls = true
			f.mu.Unlock()
		case "DATA":
			say("354 go")
			var b strings.Builder
			for {
				l, err := r.ReadString('\n')
				if err != nil {
					return
				}
				if l == ".\r\n" {
					break
				}
				b.WriteString(l)
			}
			f.mu.Lock()
			f.mails = append(f.mails, b.String())
			f.mu.Unlock()
			if !answer("DOT", "250 queued") {
				return
			}
		case "QUIT":
			say("221 bye")
			return
		default:
			if !answer(verb, "250 ok") {
				return
			}
		}
	}
}

func (f *fakeSMTP) got() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.mails
}

var sample = Message{ID: "0199a000-0000-7000-8000-000000000001", To: "shopper@example.test", Subject: "Hallo Zoë", Body: "<p>Hello</p>\n.\n<p>after a dot</p>"}

func TestSMTP(t *testing.T) {
	f := startSMTP(t, &fakeSMTP{})
	s := &SMTP{Addr: f.addr, From: "shop@example.test", Plain: true, Timeout: 2 * time.Second}
	id, err := s.Send(context.Background(), sample)
	if err != nil || id != "<0199a000-0000-7000-8000-000000000001@example.test>" {
		t.Fatal(id, err)
	}
	mail := f.got()[0]
	for _, want := range []string{"Subject: =?utf-8?q?Hallo_Zo=C3=AB?=\r\n", "To: <shopper@example.test>\r\n", "Message-ID: " + id, "Auto-Submitted: auto-generated", "after a dot"} {
		if !strings.Contains(mail, want) {
			t.Errorf("no %q in\n%s", want, mail)
		}
	}
	for _, bad := range []Message{{ID: "x", To: "a@b.test\r\nBcc: c@d.test"}, {ID: "x", To: "not an address"}, {ID: "x", To: "a@b.test", Subject: "x\r\nBcc: c@d.test"}} {
		var no *Refused
		if _, err := s.Send(context.Background(), bad); !errors.As(err, &no) || !no.Permanent {
			t.Errorf("%q: %v", bad.To, err)
		}
	}
	if len(f.got()) != 1 {
		t.Error("a malformed message was sent")
	}
}

func TestSMTPOutcomes(t *testing.T) {
	for name, c := range map[string]struct {
		step, answer                   string
		unknown, permanent, badAddress bool
		code                           string
	}{
		"unknown mailbox":         {"RCPT", "550 5.1.1 no such user shopper@example.test", false, true, true, "smtp_recipient_refused_550"},
		"we are blocked":          {"RCPT", "550 5.7.1 you are blocked", false, true, false, "smtp_recipient_refused_550"},
		"try later":               {"RCPT", "451 4.7.1 greylisted", false, false, false, "smtp_recipient_refused_451"},
		"sender refused":          {"MAIL", "553 5.1.8 who are you", false, true, false, "smtp_sender_refused_553"},
		"content refused":         {"DOT", "554 5.6.0 no", false, true, false, "smtp_message_refused_554"},
		"busy after content":      {"DOT", "451 4.3.0 later", false, false, false, "smtp_message_refused_451"},
		"dropped before handover": {"RCPT", "drop", false, false, false, "smtp_recipient_refused"},
		"dropped after handover":  {"DOT", "drop", true, false, false, ""},
	} {
		f := startSMTP(t, &fakeSMTP{script: map[string]string{c.step: c.answer}})
		s := &SMTP{Addr: f.addr, From: "shop@example.test", Plain: true, Timeout: 2 * time.Second}
		_, err := s.Send(context.Background(), sample)
		var no *Refused
		if err == nil || errors.As(err, &no) == c.unknown {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if strings.Contains(err.Error(), "shopper") {
			t.Errorf("%s: the error names the address", name)
		}
		if !c.unknown && (no.Permanent != c.permanent || no.BadAddress != c.badAddress || no.Code != c.code) {
			t.Errorf("%s: %+v", name, *no)
		}
	}
}

func TestSMTPNeedsTLS(t *testing.T) {
	var no *Refused
	plain := startSMTP(t, &fakeSMTP{})
	s := &SMTP{Addr: plain.addr, From: "shop@example.test", Timeout: 2 * time.Second}
	if _, err := s.Send(context.Background(), sample); !errors.As(err, &no) || no.Code != "smtp_tls_failed" || len(plain.got()) != 0 {
		t.Errorf("a server without TLS: %v", err)
	}
	web := httptest.NewTLSServer(nil) // only for its certificate
	defer web.Close()
	f := startSMTP(t, &fakeSMTP{cert: &tls.Config{Certificates: web.TLS.Certificates}})
	s.Addr = f.addr
	if _, err := s.Send(context.Background(), sample); !errors.As(err, &no) || no.Code != "smtp_tls_failed" {
		t.Errorf("an unknown certificate: %v", err)
	}
	s.Roots = x509.NewCertPool()
	s.Roots.AddCert(web.Certificate())
	if _, err := s.Send(context.Background(), sample); err != nil || !f.tls || len(f.got()) != 1 {
		t.Errorf("with TLS: %v", err)
	}
	down := &SMTP{Addr: "127.0.0.1:1", From: "shop@example.test", Timeout: time.Second}
	if _, err := down.Send(context.Background(), sample); !errors.As(err, &no) || no.Permanent {
		t.Errorf("unreachable: %v", err)
	}
}
