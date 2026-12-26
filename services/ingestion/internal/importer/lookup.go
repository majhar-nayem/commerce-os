package importer

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

// maxRevisions bounds the history shown with a record; the newest are kept.
const maxRevisions = 50

// RecordView is a canonical record with its history.
type RecordView struct {
	Record store.StoredRecord `json:"record"`
	// TenderID is set when the ID asked for is a tender's: Record is then the order it belongs to.
	TenderID        string           `json:"tender_id,omitempty"`
	CurrentRevision int              `json:"current_revision"`
	Revisions       []store.Revision `json:"revisions"` // newest first
}

// Record reads one revision of a record by ID. An ID names one revision, except a tender's, which stays the
// same through its order's revisions: the newest is read then. A revision above 0 asks for that one instead.
// Without a role on the record's merchant the answer is ErrNotFound, as for a record that does not exist.
func (s *Service) Record(ctx context.Context, p Principal, id string, revision int) (RecordView, error) {
	parsed, err := uuid.Parse(id)
	if err != nil {
		return RecordView{}, ErrNotFound
	}
	id = parsed.String()
	var v RecordView
	err = s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		ref, err := tx.FindCurrent(ctx, id)
		if errors.Is(err, store.ErrNotFound) {
			if ref, err = tx.OrderOfTender(ctx, id); err == nil {
				v.TenderID = id
			}
		}
		if errors.Is(err, store.ErrNotFound) { // last, as it is the slow one
			ref, err = tx.FindReplaced(ctx, id)
		}
		if err != nil {
			return err
		}
		if v.Record, err = tx.ReadRecord(ctx, ref); err != nil {
			return err
		}
		if ok, err := tx.HasRole(ctx, p.Type, p.ID, v.Record.MerchantID, ReadRoles); err != nil {
			return err
		} else if !ok {
			return ErrNotFound
		}
		if revision > 0 && revision != v.Record.Revision {
			ref, err := tx.FindRevision(ctx, v.Record, revision)
			if err != nil {
				return err
			}
			if v.Record, err = tx.ReadRecord(ctx, ref); err != nil {
				return err
			}
		}
		if v.Revisions, err = tx.ListRevisions(ctx, v.Record, maxRevisions); err != nil {
			return err
		}
		v.CurrentRevision = v.Revisions[0].Revision // the record itself is one of them
		return nil
	})
	if errors.Is(err, store.ErrNotFound) {
		err = ErrNotFound
	}
	if err != nil {
		return RecordView{}, err
	}
	return v, nil
}
