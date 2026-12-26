package messages

import (
	"strings"
	"testing"
)

func TestDefaultsRender(t *testing.T) {
	for _, k := range Catalogue {
		c, err := compile("email", Content{Subject: k.subject, Body: k.body}, k.Variables)
		if err != nil {
			t.Errorf("%s: %v", k.Key, err)
			continue
		}
		out, err := c.render(k.Sample)
		if err != nil || strings.Contains(out.Subject+out.Body, "{{") {
			t.Errorf("%s: %v %+v", k.Key, err, out)
		}
		if about := k.Sample["order_number"] + k.Sample["shop_name"]; about == "" || !strings.Contains(out.Subject, about) {
			t.Errorf("%s: %v %+v", k.Key, err, out)
		}
	}
}

func TestEscaping(t *testing.T) {
	vars := []string{"name", "link"}
	c, err := compile("email", Content{Subject: "Hi {{ name }}", Body: `<p title="{{name}}">{{ name }}</p><a href="{{ link }}">x</a>`}, vars)
	if err != nil {
		t.Fatal(err)
	}
	out, err := c.render(map[string]string{"name": "<script>alert(1)</script>\r\nBcc: a@b.example\"{{ link }}", "link": "javascript:alert(1)"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out.Body, "<script>") || strings.Contains(out.Body, "javascript:") {
		t.Errorf("not escaped: %s", out.Body)
	}
	if strings.ContainsAny(out.Subject, "\r\n") {
		t.Errorf("a header could be injected: %q", out.Subject)
	}
	if !strings.Contains(out.Subject, "{{ link }}") {
		t.Errorf("a value was read as a placeholder: %q", out.Subject)
	}
	if _, err := c.render(map[string]string{"name": "x"}); err == nil {
		t.Error("a missing value must stop the message")
	}
	sms, err := compile("sms", Content{Body: "Hi {{ name }} & co"}, vars)
	if err != nil {
		t.Fatal(err)
	}
	if out, _ := sms.render(map[string]string{"name": "A & B"}); out.Body != "Hi A & B & co" {
		t.Errorf("plain text is not HTML: %q", out.Body)
	}
}

func TestRefusedTemplates(t *testing.T) {
	for name, c := range map[string]Content{
		"code":            {"s", `{{ printf "%s" "x" }}`},
		"condition":       {"s", `{{if name}}x{{end}}`},
		"include":         {"s", `{{template "x"}}`},
		"field":           {"s", `{{ .name }}`},
		"function":        {"s", `{{ name | js }}`},
		"open":            {"s", `{{ name`},
		"close":           {"s", `name }}`},
		"unknown":         {"s", `{{ other }}`},
		"in the subject":  {"{{ .x }}", "x"},
		"two lines":       {"a\r\nBcc: x", "x"},
		"no subject":      {"", "x"},
		"empty":           {"s", "  "},
		"script":          {"s", `<script>x</script>`},
		"spaced script":   {"s", `< SCRIPT >x`},
		"handler":         {"s", `<img src=x onerror=alert(1)>`},
		"slash handler":   {"s", `<img/onerror=alert(1)>`},
		"scheme":          {"s", `<a href="javascript:x">y</a>`},
		"tab in a scheme": {"s", `<a href="java&Tab;script:x">y</a>`},
		"broken scheme":   {"s", "<a href=\"java\nscript:x\">y</a>"},
		"encoded scheme":  {"s", `<a href="jav&#x61;script:x">y</a>`},
		"iframe":          {"s", `<iframe src="https://x.example"></iframe>`},
		"form":            {"s", `<form action="https://x.example"><input name="card"></form>`},
		"meta":            {"s", `<meta http-equiv="refresh" content="0;url=https://x.example">`},
		"control":         {"s", "a\x00b"},
		"too long":        {"s", strings.Repeat("a", maxBody+1)},
		"unclosed attr":   {"s", `<a href="{{ name }}`},
		"split delimiter": {"s", `{{{ name }}`},
	} {
		if _, err := compile("email", c, []string{"name"}); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	if _, err := compile("sms", Content{"s", "x"}, nil); err == nil {
		t.Error("an SMS has no subject")
	}
}

func TestGreeting(t *testing.T) {
	for in, want := range map[string]string{
		"Amina Rahman": "Amina Rahman", "J. R. Smith": "J. R. Smith", "O'Neil-Lee": "O'Neil-Lee", "  Zoë \n ": "Zoë", "রহিম": "রহিম",
		"": "Customer", "Win at https://evil.example": "Customer", "go evil.example now": "Customer", "www.evil": "Customer",
		"<b>x</b>": "Customer", "a@b": "Customer", strings.Repeat("a", 61): "Customer",
		"Mr & Mrs Smith (Acme)": "Mr & Mrs Smith (Acme)", "Your card was charged $900, call 1-800-555-0100": "Customer",
		"evil\u3002com": "Customer", "Claim at evil\u034f.com": "Customer", "evil.\u200ccom": "Customer", "ক্ষমা দেবী": "ক্ষমা দেবী", "=?utf-8?q?http=3A=2F=2Fevil=2Ecom?=": "Customer", "John 3rd": "John 3rd",
	} {
		if got := greeting(in); got != want {
			t.Errorf("greeting(%q) = %q, want %q", in, got, want)
		}
	}
}

// A comment inside a tag must not put a forbidden one together.
func TestCommentsJoinNothing(t *testing.T) {
	for _, body := range []string{"<<!---->script>x</script>", "<<!-- -->script>alert(1)<<!-- -->/script>", "<scr<!---->ipt>x"} {
		c, err := compile("email", Content{"s", body}, nil)
		if err != nil {
			continue
		}
		if out, err := c.render(nil); err == nil && strings.Contains(strings.ToLower(out.Body), "<script") {
			t.Errorf("%q became %q", body, out.Body)
		}
	}
}
