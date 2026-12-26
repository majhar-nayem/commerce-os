package messages

import (
	"errors"
	"fmt"
	"html"
	"html/template"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// A template is text with {{ name }} placeholders and nothing else: no conditions, loops, functions or
// includes, so there is nothing in it to execute.
var placeholderRE = regexp.MustCompile(`\{\{\s*([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)\s*\}\}`)

// Markup that runs, loads or submits something. Mail clients drop most of it; ours is not the place to
// find out which do not.
var forbiddenRE = regexp.MustCompile(`(?i)<\s*/?\s*(script|iframe|frame|object|embed|applet|form|input|button|textarea|select|meta|base|link|svg|math|template|noscript|video|audio)\b` +
	`|[\s"'/]on[a-z]+\s*=|expression\s*\(|@import`)

// Schemes that run something. Browsers drop tabs and line breaks inside a URL, so they are dropped here
// before looking.
var (
	schemeRE   = regexp.MustCompile(`(?i)(javascript|vbscript|data)\s*:`)
	joinedURLs = strings.NewReplacer("\t", "", "\n", "", "\r", "")
)

// All the markup a message with a secret in it may have: text formatting, and links that lead to the secret
// and nowhere else. An image from somewhere, or a link of its own, could carry the secret there; a style could
// hide what stands between two halves of an address.
var secretMarkupRE = regexp.MustCompile(`(?i)</?(a|p|br|hr|div|span|b|strong|i|em|u|small|h[1-6]|ul|ol|li|table|tbody|thead|tr|td|th)` +
	`(\s+(class|align|dir|lang)="[^"<>{}()\\&]*"|\s+href="\{\{secret\}\}")*\s*/?>`)

// The secret where it can be read: as the whole text of a link to it, so that a click goes nowhere else.
var shownSecretRE = regexp.MustCompile(`(?i)href="\{\{secret\}\}"[^<>]*>\s*\{\{secret\}\}\s*</a\s*>`)

// What a mail program or a phone turns into a link by itself, in text that is not marked up as one.
var addressRE = regexp.MustCompile(`(?i)://|www\.|[\pL\pN][.。．｡]\pL{2,}`)

// holdsSecret checks a message whose variable name opens something for whoever has it: it must be there, and
// must reach nobody but the reader.
func holdsSecret(channel string, c Content, name string) error {
	mark := func(s string) string {
		return strings.ReplaceAll(placeholderRE.ReplaceAllString(s, "{{$1}}"), "{{"+name+"}}", "{{secret}}")
	}
	body := mark(c.Body)
	if !strings.Contains(body, "{{secret}}") {
		return fmt.Errorf("the body needs {{ %s }}: without it this message is of no use", name)
	}
	if strings.Contains(mark(c.Subject), "{{secret}}") {
		return fmt.Errorf("{{ %s }} belongs in the body, not in the subject", name)
	}
	text := secretMarkupRE.ReplaceAllString(body, "") // as it is read: tags take no room
	if channel == "email" && strings.ContainsAny(text, "<>") {
		return fmt.Errorf("this message opens an account: it may have simple formatting and links to {{ %s }} written as href=\"{{ %s }}\", but no images and no other links", name, name)
	}
	if channel == "email" && strings.Count(text, "{{secret}}") != len(shownSecretRE.FindAllString(body, -1)) {
		return fmt.Errorf("{{ %s }} may be shown only as <a href=\"{{ %s }}\">{{ %s }}</a>", name, name, name)
	}
	// "elsewhere.example/?{{ link }}" is a link to elsewhere, though nobody marked it up.
	text = strings.Map(seen, html.UnescapeString(text))
	alone := !slices.ContainsFunc(strings.Fields(text), func(w string) bool { return w != "{{secret}}" && strings.Contains(w, "{{secret}}") })
	if !alone || addressRE.MatchString(text) {
		return fmt.Errorf("this message opens an account: its text may name no other address, and {{ %s }} stands by itself, with a space before and after", name)
	}
	return nil
}

const (
	maxSubject = 300
	maxBody    = 100_000
	maxSMS     = 1600
	maxValue   = 200
)

// Content is a template's text. Subject is for email only.
type Content struct {
	Subject string `json:"subject,omitempty"`
	Body    string `json:"body"`
}

type compiled struct {
	channel string
	content Content
	vars    []string
	html    *template.Template // email
}

// compile checks a template and prepares it. allowed are the variables its kind of message has.
func compile(channel string, c Content, allowed []string) (*compiled, error) {
	limit := maxBody
	if channel == "sms" {
		limit = maxSMS
	}
	if strings.TrimSpace(c.Body) == "" || utf8.RuneCountInString(c.Body) > limit || !clean(c.Body, true) {
		return nil, fmt.Errorf("body must be 1 to %d characters of text", limit)
	}
	if (channel == "email") != (strings.TrimSpace(c.Subject) != "") {
		return nil, errors.New("an email has a subject and other channels have none")
	}
	if utf8.RuneCountInString(c.Subject) > maxSubject || !clean(c.Subject, false) {
		return nil, fmt.Errorf("subject must be at most %d characters on one line", maxSubject)
	}
	t := &compiled{channel: channel, content: c}
	for _, part := range []string{c.Subject, c.Body} {
		for _, m := range placeholderRE.FindAllStringSubmatch(part, -1) {
			if !slices.Contains(allowed, m[1]) {
				return nil, fmt.Errorf("{{ %s }} is not a variable of this message; it has %s", m[1], strings.Join(allowed, ", "))
			}
			if !slices.Contains(t.vars, m[1]) {
				t.vars = append(t.vars, m[1])
			}
		}
		if rest := placeholderRE.ReplaceAllString(part, ""); strings.Contains(rest, "{{") || strings.Contains(rest, "}}") {
			return nil, errors.New("only {{ variable }} placeholders are understood")
		}
	}
	slices.Sort(t.vars)
	if channel != "email" {
		return t, nil
	}
	plain := html.UnescapeString(c.Body)
	if forbiddenRE.MatchString(c.Body) || forbiddenRE.MatchString(plain) || schemeRE.MatchString(joinedURLs.Replace(plain)) {
		return nil, errors.New("body holds markup that runs, loads or submits something; use plain formatting, links and images")
	}
	// The source given to html/template is ours except for literal text without any "{{", so the only
	// actions in it are these lookups. The package escapes each value for the place it stands in.
	src := placeholderRE.ReplaceAllString(c.Body, `{{index . "$1"}}`)
	var err error
	if t.html, err = template.New("body").Option("missingkey=error").Parse(src); err == nil {
		sample := map[string]string{}
		for _, v := range allowed {
			sample[v] = "x"
		}
		err = t.html.Execute(new(strings.Builder), sample) // escaping problems show at the first run
	}
	if err != nil {
		return nil, errors.New("body is not well-formed HTML around its placeholders")
	}
	return t, nil
}

// render fills in the values. A missing one is an error: a message with a hole in it is not sent.
func (t *compiled) render(values map[string]string) (Content, error) {
	vals := make(map[string]string, len(t.vars))
	for _, v := range t.vars {
		s := oneLine(values[v])
		if s == "" {
			return Content{}, fmt.Errorf("no value for %s", v)
		}
		vals[v] = s
	}
	fill := func(text string) string {
		return placeholderRE.ReplaceAllStringFunc(text, func(m string) string { return vals[placeholderRE.FindStringSubmatch(m)[1]] })
	}
	out := Content{Subject: fill(t.content.Subject)}
	if t.html == nil {
		out.Body = fill(t.content.Body)
		return out, nil
	}
	var b strings.Builder
	if err := t.html.Execute(&b, vals); err != nil {
		return Content{}, errors.New("the body could not be rendered")
	}
	out.Body = b.String()
	return out, nil
}

func clean(s string, lines bool) bool {
	return utf8.ValidString(s) && !strings.ContainsFunc(s, func(r rune) bool {
		return unicode.IsControl(r) && !(lines && (r == '\n' || r == '\r' || r == '\t'))
	})
}

// oneLine makes a value safe for a subject line and an SMS: no control characters, of bounded length.
func oneLine(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) {
			return ' '
		}
		return r
	}, strings.ToValidUTF8(s, ""))
	// "=?" would start an encoded word: a mail program would decode what the checks here saw as plain text.
	s = strings.ReplaceAll(strings.Join(strings.Fields(s), " "), "=?", "= ?")
	if r := []rune(s); len(r) > maxValue {
		s = string(r[:maxValue])
	}
	return s
}

var linkRE = regexp.MustCompile(`(?i)://|www\.|[@/\\<>]|[\pL\pN]\.[\pL]{2,}`)

// seen drops what a reader does not see as a letter of its own, so that it cannot hide a link.
func seen(r rune) rune {
	if unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf) {
		return -1
	}
	return r
}

// greeting is the customer's name as a message shows it. A shopper types their own name and somebody
// else's address: a "name" that is a link, an amount or a number to call would make us send their
// message. So only what names are made of passes: letters, a few signs, and at most three digits.
func greeting(name string) string {
	name = oneLine(name)
	digits := 0
	odd := strings.ContainsFunc(name, func(r rune) bool {
		if unicode.IsDigit(r) {
			digits++
			return digits > 3
		}
		return !unicode.IsLetter(r) && !unicode.IsMark(r) && !strings.ContainsRune(" .,'’`-‐·&()\u200c\u200d", r)
	})
	if name == "" || odd || utf8.RuneCountInString(name) > 60 || linkRE.MatchString(strings.Map(seen, name)) {
		return "Customer"
	}
	return name
}
