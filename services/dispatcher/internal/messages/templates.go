package messages

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/core"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
)

// Service runs the use cases of templates and messages.
type Service struct {
	Channels []string // channels somebody carries messages of
	Locale   string   // the locale messages are sent in
}

// Template is the text of one kind of message, in one language and channel, for one merchant or, without
// one, for every merchant that has none of its own.
type Template struct {
	ID            string    `json:"id"`
	MerchantID    *string   `json:"merchant_id"`
	Key           string    `json:"key"`
	Locale        string    `json:"locale"`
	Channel       string    `json:"channel"`
	Category      string    `json:"category"`
	Status        string    `json:"status"`
	ActiveVersion *int      `json:"active_version"`
	LatestVersion int       `json:"latest_version"`
	CreatedAt     time.Time `json:"created_at"`
	Version       int64     `json:"version"`

	Versions []TemplateVersion `json:"versions,omitempty"`
}

// TemplateVersion is one text; it never changes.
type TemplateVersion struct {
	Version   int       `json:"version"`
	Subject   *string   `json:"subject"`
	Body      string    `json:"body"`
	Variables []string  `json:"variables"`
	CreatedBy string    `json:"created_by"`
	CreatedAt time.Time `json:"created_at"`
}

const templateCols = `t.id::text, t.merchant_id::text, t.key, t.locale, t.channel, t.category, t.status, t.active_version,
	coalesce((SELECT max(v.version) FROM message_template_versions v WHERE v.tenant_id = t.tenant_id AND v.template_id = t.id), 0),
	t.created_at, t.version`

func scanTemplate(row pgx.CollectableRow) (Template, error) {
	var t Template
	err := row.Scan(&t.ID, &t.MerchantID, &t.Key, &t.Locale, &t.Channel, &t.Category, &t.Status, &t.ActiveVersion,
		&t.LatestVersion, &t.CreatedAt, &t.Version)
	return t, err
}

func one[T any](rows pgx.Rows, err error, scan pgx.RowToFunc[T], what string) (T, error) {
	var zero T
	if err != nil {
		return zero, err
	}
	v, err := pgx.CollectExactlyOneRow(rows, scan)
	if errors.Is(err, pgx.ErrNoRows) {
		return zero, core.NotFound(what)
	}
	return v, err
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// TemplateInput is a new template.
type TemplateInput struct {
	Key     string `json:"key"`
	Locale  string `json:"locale"`
	Channel string `json:"channel"`
	Content
}

var localeRE = regexp.MustCompile(`^[a-z]{2}(-[A-Z]{2})?$`)

// CreateTemplate writes a draft with its first version.
func (s *Service) CreateTemplate(ctx context.Context, tx store.Tx, p core.Principal, merchantID string, in TemplateInput) (Template, error) {
	if err := core.Check(ctx, tx, p, merchantID, core.Access{What: "merchant", Roles: core.TemplateRoles, Write: true}); err != nil {
		return Template{}, err
	}
	k, ok := Find(in.Key)
	switch {
	case !ok:
		return Template{}, core.Invalid("key is not a kind of message; see GET /v1/message-keys")
	case !localeRE.MatchString(in.Locale):
		return Template{}, core.Invalid("locale must look like en or en-GB")
	case in.Channel != "email" && in.Channel != "sms" && in.Channel != "push":
		return Template{}, core.Invalid("channel must be email, sms or push")
	}
	id, err := s.insert(ctx, tx, p, merchantID, k, in.Locale, in.Channel, in.Content)
	if err != nil {
		return Template{}, err
	}
	if id == "" {
		return Template{}, core.Conflict("template_exists", "there is already a template for this key, locale and channel; add a version to it")
	}
	return s.changed(ctx, tx, p, id, "created", map[string]any{"version": 1})
}

// changed reads a template as a change left it and records that change.
func (s *Service) changed(ctx context.Context, tx store.Tx, p core.Principal, id, what string, details map[string]any) (Template, error) {
	t, err := s.template(ctx, tx, p, id, false)
	if err != nil {
		return t, err
	}
	details["key"], details["locale"], details["channel"] = t.Key, t.Locale, t.Channel
	return t, core.Audit(ctx, tx, p, deref(t.MerchantID), "message_template."+what, "message_template", t.ID, details)
}

// insert writes a template with version 1, or returns "" when there is one already.
func (s *Service) insert(ctx context.Context, tx store.Tx, p core.Principal, merchantID string, k Key, locale, channel string, c Content) (string, error) {
	var id string
	err := tx.QueryRow(ctx, `
		INSERT INTO message_templates (tenant_id, merchant_id, key, locale, channel, category, created_by)
		VALUES ($1, nullif($2, '')::uuid, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING id::text`,
		tx.TenantID, merchantID, k.Key, locale, channel, k.Category, p.ID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return id, addVersion(ctx, tx, p, id, k, channel, 1, c)
}

func addVersion(ctx context.Context, tx store.Tx, p core.Principal, id string, k Key, channel string, n int, c Content) error {
	t, err := compile(channel, c, k.Variables)
	if err != nil {
		return core.Invalid("%s", err)
	}
	if k.must != "" {
		if err := holdsSecret(channel, c, k.must); err != nil {
			return core.Invalid("%s", err)
		}
	}
	vars := t.vars
	if vars == nil {
		vars = []string{}
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO message_template_versions (tenant_id, template_id, version, subject_template, body_template, variables, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`, tx.TenantID, id, n, core.Nullable(c.Subject), c.Body, vars, p.ID)
	return err
}

// Templates pages a merchant's own templates, or the shared ones when merchantID is empty.
func (s *Service) Templates(ctx context.Context, tx store.Tx, p core.Principal, merchantID string, after *string, limit int) ([]Template, error) {
	if err := core.Check(ctx, tx, p, merchantID, core.Access{What: "merchant"}); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT `+templateCols+` FROM message_templates t
		 WHERE t.tenant_id = $1 AND t.merchant_id IS NOT DISTINCT FROM nullif($2, '')::uuid AND ($3::uuid IS NULL OR t.id > $3)
		 ORDER BY t.id LIMIT $4`, tx.TenantID, merchantID, after, core.Page(limit))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanTemplate)
}

// Template returns one with its versions, newest first.
func (s *Service) Template(ctx context.Context, tx store.Tx, p core.Principal, id string) (Template, error) {
	t, err := s.template(ctx, tx, p, id, false)
	if err != nil {
		return t, err
	}
	rows, err := tx.Query(ctx, `SELECT version, subject_template, body_template, variables, created_by::text, created_at
		  FROM message_template_versions WHERE tenant_id = $1 AND template_id = $2 ORDER BY version DESC LIMIT 50`, tx.TenantID, t.ID)
	if err != nil {
		return t, err
	}
	t.Versions, err = pgx.CollectRows(rows, pgx.RowToStructByPos[TemplateVersion])
	return t, err
}

func (s *Service) template(ctx context.Context, tx store.Tx, p core.Principal, id string, write bool) (Template, error) {
	id, err := core.ID(id, "template")
	if err != nil {
		return Template{}, err
	}
	a := core.Access{What: "template"}
	lock := ""
	if write {
		a.Roles, a.Write, lock = core.TemplateRoles, true, " FOR NO KEY UPDATE OF t"
	}
	rows, err := tx.Query(ctx, `SELECT `+templateCols+` FROM message_templates t WHERE t.tenant_id = $1 AND t.id = $2`+lock, tx.TenantID, id)
	t, err := one(rows, err, scanTemplate, "template")
	if err != nil {
		return t, err
	}
	return t, core.Check(ctx, tx, p, deref(t.MerchantID), a)
}

// AddVersion writes the next version. What is being sent does not change until it is activated.
func (s *Service) AddVersion(ctx context.Context, tx store.Tx, p core.Principal, id string, c Content) (Template, error) {
	t, err := s.template(ctx, tx, p, id, true)
	if err != nil {
		return t, err
	}
	if t.Status == "retired" {
		return t, core.Conflict("template_retired", "the template is retired")
	}
	k, ok := Find(t.Key)
	if !ok {
		return t, core.Conflict("key_retired", "this kind of message is no longer sent")
	}
	// The count above was read before the lock was granted; this one after.
	var last int
	if err := tx.QueryRow(ctx, `SELECT coalesce(max(version), 0) FROM message_template_versions WHERE tenant_id = $1 AND template_id = $2`,
		tx.TenantID, t.ID).Scan(&last); err != nil {
		return t, err
	}
	if err := addVersion(ctx, tx, p, t.ID, k, t.Channel, last+1, c); err != nil {
		return t, err
	}
	return s.changed(ctx, tx, p, t.ID, "version_added", map[string]any{"version": last + 1})
}

// Activate makes a version the one that is sent. Messages already waiting keep the version they have.
func (s *Service) Activate(ctx context.Context, tx store.Tx, p core.Principal, id string, version int) (Template, error) {
	t, err := s.template(ctx, tx, p, id, true)
	if err != nil {
		return t, err
	}
	if t.Status == "retired" {
		return t, core.Conflict("template_retired", "the template is retired")
	}
	if !slices.Contains(s.Channels, t.Channel) {
		return t, core.Conflict("channel_unavailable", "nothing carries %s messages yet", t.Channel)
	}
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM message_template_versions WHERE tenant_id = $1 AND template_id = $2 AND version = $3)`,
		tx.TenantID, t.ID, version).Scan(&exists); err != nil {
		return t, err
	}
	if !exists {
		return t, core.Invalid("the template has no version %d", version)
	}
	if err := activate(ctx, tx, t.ID, version); err != nil {
		return t, err
	}
	if t.ActiveVersion != nil && *t.ActiveVersion == version { // it was the one already
		return s.template(ctx, tx, p, t.ID, false)
	}
	return s.changed(ctx, tx, p, t.ID, "activated", map[string]any{"version": version, "previous_version": t.ActiveVersion})
}

func activate(ctx context.Context, tx store.Tx, id string, version int) error {
	_, err := tx.Exec(ctx, `UPDATE message_templates SET status = 'active', active_version = $3 WHERE tenant_id = $1 AND id = $2`,
		tx.TenantID, id, version)
	return err
}

// Retire stops a template for good; the shared one, if there is one, is used again.
func (s *Service) Retire(ctx context.Context, tx store.Tx, p core.Principal, id string) (Template, error) {
	t, err := s.template(ctx, tx, p, id, true)
	if err != nil {
		return t, err
	}
	if t.Status != "active" {
		return t, core.Conflict("template_not_active", "the template is %s", t.Status)
	}
	if _, err := tx.Exec(ctx, `UPDATE message_templates SET status = 'retired' WHERE tenant_id = $1 AND id = $2`, tx.TenantID, t.ID); err != nil {
		return t, err
	}
	return s.changed(ctx, tx, p, t.ID, "retired", map[string]any{"version": t.ActiveVersion})
}

// PreviewInput picks what to preview: a version (the latest when 0), or a text not saved yet.
type PreviewInput struct {
	Version int      `json:"version"`
	Content *Content `json:"content"`
}

// Preview renders with the catalogue's sample values. It never reads a customer.
func (s *Service) Preview(ctx context.Context, tx store.Tx, p core.Principal, id string, in PreviewInput) (Content, error) {
	t, err := s.template(ctx, tx, p, id, false)
	if err != nil {
		return Content{}, err
	}
	k, ok := Find(t.Key)
	if !ok {
		return Content{}, core.Conflict("key_retired", "this kind of message is no longer sent")
	}
	var c Content
	switch {
	case in.Content != nil && in.Version != 0:
		return c, core.Invalid("send a version or a content, not both")
	case in.Content != nil:
		c = *in.Content
	default:
		if in.Version == 0 {
			in.Version = t.LatestVersion
		}
		var subject *string
		err := tx.QueryRow(ctx, `SELECT subject_template, body_template FROM message_template_versions
			 WHERE tenant_id = $1 AND template_id = $2 AND version = $3`, tx.TenantID, t.ID, in.Version).Scan(&subject, &c.Body)
		if errors.Is(err, pgx.ErrNoRows) {
			return c, core.Invalid("the template has no version %d", in.Version)
		}
		if err != nil {
			return c, err
		}
		c.Subject = deref(subject)
	}
	ct, err := compile(t.Channel, c, k.Variables)
	if err != nil {
		return Content{}, core.Invalid("%s", err)
	}
	return ct.render(k.Sample)
}

// InstallDefaults gives the tenant a shared, active email template for every kind of message that has
// none, in the locale messages are sent in, and returns the keys it added.
func (s *Service) InstallDefaults(ctx context.Context, tx store.Tx, p core.Principal) ([]string, error) {
	if err := core.Check(ctx, tx, p, "", core.Access{What: "template", Roles: core.TemplateRoles, Write: true}); err != nil {
		return nil, err
	}
	added, ids := []string{}, []string{}
	for _, k := range Catalogue {
		id, err := s.insert(ctx, tx, p, "", k, s.Locale, "email", Content{Subject: k.subject, Body: k.body})
		if err != nil {
			return nil, err
		}
		if id == "" {
			continue
		}
		if err := activate(ctx, tx, id, 1); err != nil {
			return nil, err
		}
		added, ids = append(added, k.Key), append(ids, id)
	}
	if len(added) == 0 {
		return added, nil
	}
	// One request, one entry: on the tenant, whose shared templates these are.
	return added, core.Audit(ctx, tx, p, "", "message_template.defaults_installed", "tenant", tx.TenantID,
		map[string]any{"count": len(added), "keys": added, "template_ids": ids, "locale": s.Locale})
}
