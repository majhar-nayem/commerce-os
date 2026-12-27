package catalog

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

// CategoryView is one category.
type CategoryView struct {
	ID   string `json:"id"`
	Path string `json:"path"`
	Name string `json:"name"`
}

func checkPath(path string) error {
	if !pathRE.MatchString(path) {
		return invalid("path must be 1 to 8 dot-separated labels of lowercase letters, digits, _ or -")
	}
	return nil
}

// CreateCategory adds a category under an existing parent (checked at commit).
func (s *Service) CreateCategory(ctx context.Context, tx store.Tx, p Principal, meta Meta, merchantID string, in CreateCategory) (CategoryView, error) {
	merchant, err := canonical(merchantID, "merchant")
	if err != nil {
		return CategoryView{}, err
	}
	in.Path, in.Name = strings.TrimSpace(in.Path), strings.TrimSpace(in.Name)
	if err := checkPath(in.Path); err != nil {
		return CategoryView{}, err
	}
	if err := text("name", in.Name, 1, 100); err != nil {
		return CategoryView{}, err
	}
	if err := access(ctx, tx, p, merchant, "merchant", true); err != nil {
		return CategoryView{}, err
	}
	if err := tx.LockCategories(ctx, merchant); err != nil {
		return CategoryView{}, err
	}
	var c CategoryView
	if err := tx.QueryRow(ctx, `
		INSERT INTO categories (tenant_id, merchant_id, path, name) VALUES ($1, $2::uuid, $3::ltree, $4)
		RETURNING id::text, path::text, name`, tx.TenantID, merchant, in.Path, in.Name).Scan(&c.ID, &c.Path, &c.Name); err != nil {
		return CategoryView{}, err
	}
	return c, audit(ctx, tx, p, meta, merchant, "category.created", "category", c.ID, nil)
}

// ListCategories returns a merchant's category tree in path order.
func (s *Service) ListCategories(ctx context.Context, tx store.Tx, p Principal, merchantID string) ([]CategoryView, error) {
	merchant, err := canonical(merchantID, "merchant")
	if err != nil {
		return nil, err
	}
	if err := access(ctx, tx, p, merchant, "merchant", false); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT id::text, path::text, name FROM categories WHERE merchant_id = $1::uuid ORDER BY path LIMIT $2`,
		merchant, maxCategoryCount)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[CategoryView])
}

// category loads a category for a change, checks the caller may change its merchant's catalog and takes
// the merchant's category lock. The path is read again under the lock: a concurrent move may have
// changed it while this transaction waited.
func category(ctx context.Context, tx store.Tx, p Principal, id string) (merchant, path, name string, err error) {
	if id, err = canonical(id, "category"); err != nil {
		return "", "", "", err
	}
	read := func() error {
		err := tx.QueryRow(ctx, `SELECT merchant_id::text, path::text, name FROM categories WHERE id = $1::uuid`, id).
			Scan(&merchant, &path, &name)
		if errors.Is(err, pgx.ErrNoRows) {
			return notFound("category")
		}
		return err
	}
	if err = read(); err != nil {
		return "", "", "", err
	}
	if err = access(ctx, tx, p, merchant, "category", true); err != nil {
		return "", "", "", err
	}
	if err = tx.LockCategories(ctx, merchant); err != nil {
		return "", "", "", err
	}
	return merchant, path, name, read()
}

// productsUnder lists the products filed in a category or anything below it. More than maxReemit is
// refused: each would be re-announced in this one transaction.
func productsUnder(ctx context.Context, tx store.Tx, merchant, path string) ([]string, error) {
	rows, err := tx.Query(ctx, `
		SELECT DISTINCT pc.product_id::text
		  FROM categories c JOIN product_categories pc ON pc.tenant_id = c.tenant_id AND pc.category_id = c.id
		 WHERE c.merchant_id = $1::uuid AND c.path <@ $2::ltree
		 ORDER BY 1 LIMIT $3`, merchant, path, maxReemit+1)
	if err != nil {
		return nil, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err == nil && len(ids) > maxReemit {
		err = conflict("too_many_products", "this change would re-announce more than %d products", maxReemit)
	}
	return ids, err
}

// reannounce sends the new snapshot of each product a category change altered. The products were
// locked and moved to their next version before the change (lockProducts).
func reannounce(ctx context.Context, tx store.Tx, meta Meta, ids []string) error {
	for _, id := range ids {
		if _, err := reload(ctx, tx, meta, id, event{typ: TypeProductUpdated}); err != nil {
			return err
		}
	}
	return nil
}

// UpdateCategory renames a category or moves it, with its whole subtree, to a new path. Products filed
// anywhere in the subtree carry category paths and names in their snapshot, so each is re-announced.
func (s *Service) UpdateCategory(ctx context.Context, tx store.Tx, p Principal, meta Meta, id string, in UpdateCategory) (CategoryView, error) {
	if in.Name == nil && in.Path == nil {
		return CategoryView{}, invalid("send a name, a path or both")
	}
	if in.Name != nil {
		n := strings.TrimSpace(*in.Name)
		if err := text("name", n, 1, 100); err != nil {
			return CategoryView{}, err
		}
		in.Name = &n
	}
	if in.Path != nil {
		np := strings.TrimSpace(*in.Path)
		if err := checkPath(np); err != nil {
			return CategoryView{}, err
		}
		in.Path = &np
	}
	merchant, old, name, err := category(ctx, tx, p, id)
	if err != nil {
		return CategoryView{}, err
	}
	id, _ = canonical(id, "category")
	if (in.Name == nil || *in.Name == name) && (in.Path == nil || *in.Path == old) {
		// Nothing changes: no product is touched or re-announced.
		return CategoryView{ID: id, Path: old, Name: name}, nil
	}
	if in.Path != nil && strings.HasPrefix(*in.Path, old+".") {
		return CategoryView{}, invalid("a category cannot move inside itself")
	}
	if in.Path != nil && *in.Path != old {
		var depth int // levels below the moved category
		if err := tx.QueryRow(ctx, `SELECT coalesce(max(nlevel(path)), 0) - nlevel($2::ltree) FROM categories
		                             WHERE merchant_id = $1::uuid AND path <@ $2::ltree`, merchant, old).Scan(&depth); err != nil {
			return CategoryView{}, err
		}
		if strings.Count(*in.Path, ".")+1+depth > 8 {
			return CategoryView{}, invalid("moving this subtree there would make it deeper than 8 levels")
		}
	}
	affected, err := productsUnder(ctx, tx, merchant, old)
	if err != nil {
		return CategoryView{}, err
	}
	// Products first, then categories: the order a product change takes them in (its row, then the
	// category's key when filing it), so the two cannot deadlock.
	if err := lockProducts(ctx, tx, affected); err != nil {
		return CategoryView{}, err
	}
	if in.Name != nil {
		if _, err := tx.Exec(ctx, `UPDATE categories SET name = $2 WHERE id = $1::uuid`, id, *in.Name); err != nil {
			return CategoryView{}, err
		}
	}
	if in.Path != nil && *in.Path != old {
		// The category and its descendants keep their place below the moved node; the new parent is
		// checked at commit (categories_parent_exists).
		if _, err := tx.Exec(ctx, `
			UPDATE categories SET path = CASE WHEN path = $2::ltree THEN $3::ltree
			                                  ELSE $3::ltree || subpath(path, nlevel($2::ltree)) END
			 WHERE merchant_id = $1::uuid AND path <@ $2::ltree`, merchant, old, *in.Path); err != nil {
			return CategoryView{}, err
		}
	}
	if err := reannounce(ctx, tx, meta, affected); err != nil {
		return CategoryView{}, err
	}
	var c CategoryView
	if err := tx.QueryRow(ctx, `SELECT id::text, path::text, name FROM categories WHERE id = $1::uuid`, id).Scan(&c.ID, &c.Path, &c.Name); err != nil {
		return CategoryView{}, err
	}
	changed := []string{}
	if c.Name != name {
		changed = append(changed, "name")
	}
	if c.Path != old {
		changed = append(changed, "path")
	}
	return c, audit(ctx, tx, p, meta, merchant, "category.updated", "category", id,
		map[string]any{"changed": changed, "product_count": len(affected)})
}

// DeleteCategory deletes a category without children (checked at commit) and unfiles its products.
func (s *Service) DeleteCategory(ctx context.Context, tx store.Tx, p Principal, meta Meta, id string) error {
	merchant, path, _, err := category(ctx, tx, p, id)
	if err != nil {
		return err
	}
	id, _ = canonical(id, "category")
	var children bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM categories WHERE merchant_id = $1::uuid AND path ~ ($2 || '.*{1}')::lquery)`,
		merchant, path).Scan(&children); err != nil {
		return err
	}
	if children {
		return conflict("category_has_children", "move or delete the category's children first")
	}
	affected, err := productsUnder(ctx, tx, merchant, path)
	if err != nil {
		return err
	}
	if err := lockProducts(ctx, tx, affected); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM categories WHERE id = $1::uuid`, id); err != nil {
		return err
	}
	if err := reannounce(ctx, tx, meta, affected); err != nil {
		return err
	}
	return audit(ctx, tx, p, meta, merchant, "category.deleted", "category", id, map[string]any{"product_count": len(affected)})
}
