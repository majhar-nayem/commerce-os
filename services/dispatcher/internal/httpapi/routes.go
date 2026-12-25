package httpapi

import (
	"context"
	"net/http"

	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/core"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/messages"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/webhooks"
)

func (a *API) eventTypes(w http.ResponseWriter, _ *http.Request, _ caller) {
	writeJSON(w, http.StatusOK, map[string]any{"event_types": a.Webhooks.Types})
}

func (a *API) createEndpoint(w http.ResponseWriter, r *http.Request, c caller) {
	var in webhooks.EndpointInput
	a.mutate(w, r, c, &in, true, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		m, err := merchant(r)
		if err != nil {
			return nil, err
		}
		return a.Webhooks.Create(ctx, tx, c.principal, m, in)
	})
}

func (a *API) listEndpoints(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		m, err := merchant(r)
		if err != nil {
			return nil, err
		}
		p, err := paging(r, "after")
		if err != nil {
			return nil, err
		}
		list, err := a.Webhooks.List(ctx, tx, c.principal, m, p.cursor, p.limit)
		return pageOf("webhook_endpoints", list, "after", p, func(e webhooks.Endpoint) string { return e.ID }), err
	})
}

func (a *API) getEndpoint(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Webhooks.Get(ctx, tx, c.principal, r.PathValue("id"))
	})
}

func (a *API) updateEndpoint(w http.ResponseWriter, r *http.Request, c caller) {
	var in webhooks.EndpointInput
	a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Webhooks.Update(ctx, tx, c.principal, r.PathValue("id"), in)
	})
}

func (a *API) rotateSecret(w http.ResponseWriter, r *http.Request, c caller) {
	var in struct {
		OverlapHours *int `json:"overlap_hours"`
	}
	a.mutate(w, r, c, &in, true, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Webhooks.Rotate(ctx, tx, c.principal, r.PathValue("id"), in.OverlapHours)
	})
}

func (a *API) testEndpoint(w http.ResponseWriter, r *http.Request, c caller) {
	a.mutate(w, r, c, nil, false, http.StatusAccepted, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Webhooks.Ping(ctx, tx, c.principal, r.PathValue("id"))
	})
}

func (a *API) listDeliveries(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		p, err := paging(r, "before")
		if err != nil {
			return nil, err
		}
		list, err := a.Webhooks.Deliveries(ctx, tx, c.principal, r.PathValue("id"), r.URL.Query().Get("status"), p.cursor, p.limit)
		return pageOf("webhook_deliveries", list, "before", p, func(d webhooks.Delivery) string { return d.ID }), err
	})
}

func (a *API) getDelivery(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Webhooks.Delivery(ctx, tx, c.principal, r.PathValue("id"))
	})
}

func (a *API) redeliver(w http.ResponseWriter, r *http.Request, c caller) {
	a.mutate(w, r, c, nil, false, http.StatusAccepted, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Webhooks.Redeliver(ctx, tx, c.principal, r.PathValue("id"))
	})
}

func (a *API) messageKeys(w http.ResponseWriter, _ *http.Request, _ caller) {
	writeJSON(w, http.StatusOK, map[string]any{"message_keys": messages.Catalogue, "locale": a.Messages.Locale, "channels": a.Messages.Channels})
}

func (a *API) createTemplate(w http.ResponseWriter, r *http.Request, c caller) {
	var in messages.TemplateInput
	a.mutate(w, r, c, &in, false, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		m, err := merchant(r)
		if err != nil {
			return nil, err
		}
		return a.Messages.CreateTemplate(ctx, tx, c.principal, m, in)
	})
}

func (a *API) listTemplates(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		m, err := merchant(r)
		if err != nil {
			return nil, err
		}
		p, err := paging(r, "after")
		if err != nil {
			return nil, err
		}
		list, err := a.Messages.Templates(ctx, tx, c.principal, m, p.cursor, p.limit)
		return pageOf("message_templates", list, "after", p, func(t messages.Template) string { return t.ID }), err
	})
}

func (a *API) getTemplate(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Messages.Template(ctx, tx, c.principal, r.PathValue("id"))
	})
}

func (a *API) addVersion(w http.ResponseWriter, r *http.Request, c caller) {
	var in messages.Content
	a.mutate(w, r, c, &in, false, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Messages.AddVersion(ctx, tx, c.principal, r.PathValue("id"), in)
	})
}

func (a *API) activateTemplate(w http.ResponseWriter, r *http.Request, c caller) {
	var in struct {
		Version int `json:"version"`
	}
	a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Messages.Activate(ctx, tx, c.principal, r.PathValue("id"), in.Version)
	})
}

func (a *API) retireTemplate(w http.ResponseWriter, r *http.Request, c caller) {
	a.mutate(w, r, c, nil, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Messages.Retire(ctx, tx, c.principal, r.PathValue("id"))
	})
}

// previewTemplate changes nothing; it is a POST because it can carry a text.
func (a *API) previewTemplate(w http.ResponseWriter, r *http.Request, c caller) {
	var in messages.PreviewInput
	if _, ok := body(w, r, &in); !ok {
		return
	}
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Messages.Preview(ctx, tx, c.principal, r.PathValue("id"), in)
	})
}

func (a *API) installDefaults(w http.ResponseWriter, r *http.Request, c caller) {
	a.mutate(w, r, c, nil, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		added, err := a.Messages.InstallDefaults(ctx, tx, c.principal)
		return map[string]any{"added": added}, err
	})
}

func (a *API) listMessages(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		m, err := merchant(r)
		if err != nil {
			return nil, err
		}
		p, err := paging(r, "before")
		if err != nil {
			return nil, err
		}
		order, err := core.OptionalID(r.URL.Query().Get("order_id"), "order_id")
		if err != nil {
			return nil, err
		}
		list, err := a.Messages.Messages(ctx, tx, c.principal, m, r.URL.Query().Get("status"), order, p.cursor, p.limit)
		return pageOf("messages", list, "before", p, func(m messages.Message) string { return m.ID }), err
	})
}

func (a *API) getMessage(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Messages.Message(ctx, tx, c.principal, r.PathValue("id"))
	})
}

func (a *API) retryMessage(w http.ResponseWriter, r *http.Request, c caller) {
	a.mutate(w, r, c, nil, false, http.StatusAccepted, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Messages.Retry(ctx, tx, c.principal, r.PathValue("id"))
	})
}
