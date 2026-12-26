package catalog

import (
	"encoding/json"
	"strings"
	"time"

	catalogv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/catalog/v1"
)

// ProductView is a product as the API returns it.
type ProductView struct {
	ID          string          `json:"id"`
	MerchantID  string          `json:"merchant_id"`
	Version     int64           `json:"version"`
	Handle      string          `json:"handle"`
	Title       string          `json:"title"`
	Description string          `json:"description"`
	Status      string          `json:"status"`
	PublishAt   *time.Time      `json:"publish_at"`
	Attributes  json.RawMessage `json:"attributes"`
	SEO         json.RawMessage `json:"seo"`
	Options     []string        `json:"options"`
	Variants    []VariantView   `json:"variants"`
	Media       []MediaView     `json:"media"`
	Categories  []CategoryView  `json:"categories"`
	UpdatedAt   time.Time       `json:"updated_at"`
}

// VariantView is one variant.
type VariantView struct {
	ID           string   `json:"id"`
	SKU          string   `json:"sku"`
	OptionValues []string `json:"option_values"`
	Status       string   `json:"status"`
	TaxClass     string   `json:"tax_class"`
	WeightGrams  *int32   `json:"weight_grams"`
	Barcode      string   `json:"barcode,omitempty"`
}

// MediaView is one media item.
type MediaView struct {
	ID          string `json:"id"`
	VariantID   string `json:"variant_id,omitempty"`
	ObjectKey   string `json:"object_key"`
	ContentType string `json:"content_type"`
	AltText     string `json:"alt_text"`
	Position    int32  `json:"position"`
}

// StorefrontProduct is what an anonymous shopper may see: an allow-list, so internal fields (barcode,
// tax class, version, merchant) never reach the storefront because someone added them to ProductView.
type StorefrontProduct struct {
	ID          string              `json:"id"`
	Handle      string              `json:"handle"`
	Title       string              `json:"title"`
	Description string              `json:"description"`
	Attributes  json.RawMessage     `json:"attributes"`
	SEO         json.RawMessage     `json:"seo"`
	Options     []string            `json:"options"`
	Variants    []StorefrontVariant `json:"variants"`
	Media       []StorefrontMedia   `json:"media"`
	Categories  []StorefrontPath    `json:"categories"`
}

// StorefrontVariant is a purchasable variant as a shopper sees it.
type StorefrontVariant struct {
	ID           string   `json:"id"`
	SKU          string   `json:"sku"`
	OptionValues []string `json:"option_values"`
}

// StorefrontMedia is an image or video as a shopper sees it.
type StorefrontMedia struct {
	VariantID   string `json:"variant_id,omitempty"`
	ObjectKey   string `json:"object_key"`
	ContentType string `json:"content_type"`
	AltText     string `json:"alt_text"`
}

// StorefrontVariantOf is a variant with what a cart shows of its product.
type StorefrontVariantOf struct {
	StorefrontVariant
	Options    []string        `json:"options"`
	Handle     string          `json:"handle"`
	Title      string          `json:"title"`
	Attributes json.RawMessage `json:"attributes"`
	// For the delivery options that fit the parcel; null when the merchant gave none.
	WeightGrams *int64 `json:"weight_grams"`
}

// StorefrontPath is a category the product is filed in.
type StorefrontPath struct {
	Path string `json:"path"`
	Name string `json:"name"`
}

// Storefront converts a published snapshot (already stripped of archived variants) for shoppers.
func Storefront(p *catalogv1.Product) StorefrontProduct {
	v := StorefrontProduct{ID: p.ProductId, Handle: p.Handle, Title: p.Title, Description: p.Description,
		Attributes: json.RawMessage(p.AttributesJson), SEO: json.RawMessage(p.SeoJson), Options: p.Options,
		Variants: []StorefrontVariant{}, Media: []StorefrontMedia{}, Categories: []StorefrontPath{}}
	if v.Options == nil {
		v.Options = []string{}
	}
	for _, x := range p.Variants {
		v.Variants = append(v.Variants, StorefrontVariant{ID: x.VariantId, SKU: x.Sku, OptionValues: x.OptionValues})
	}
	for _, m := range p.Media {
		v.Media = append(v.Media, StorefrontMedia{VariantID: m.VariantId, ObjectKey: m.ObjectKey, ContentType: m.ContentType, AltText: m.AltText})
	}
	for _, c := range p.Categories {
		v.Categories = append(v.Categories, StorefrontPath{Path: c.Path, Name: c.Name})
	}
	return v
}

// StatusName is the API spelling of a product status.
func StatusName(s catalogv1.ProductStatus) string {
	return strings.ToLower(strings.TrimPrefix(s.String(), "PRODUCT_STATUS_"))
}

// View converts a snapshot for the API.
func View(p *catalogv1.Product) ProductView {
	v := ProductView{
		ID: p.ProductId, MerchantID: p.MerchantId, Version: p.Version, Handle: p.Handle, Title: p.Title,
		Description: p.Description, Status: StatusName(p.Status), Attributes: json.RawMessage(p.AttributesJson),
		SEO: json.RawMessage(p.SeoJson), Options: p.Options, UpdatedAt: p.UpdatedAt.AsTime(),
		Variants: make([]VariantView, 0, len(p.Variants)), Media: make([]MediaView, 0, len(p.Media)),
		Categories: make([]CategoryView, 0, len(p.Categories)),
	}
	if v.Options == nil {
		v.Options = []string{}
	}
	if p.PublishAt != nil {
		t := p.PublishAt.AsTime()
		v.PublishAt = &t
	}
	for _, x := range p.Variants {
		v.Variants = append(v.Variants, VariantView{ID: x.VariantId, SKU: x.Sku, OptionValues: x.OptionValues,
			Status: strings.ToLower(strings.TrimPrefix(x.Status.String(), "VARIANT_STATUS_")), TaxClass: x.TaxClass,
			WeightGrams: x.WeightGrams, Barcode: x.Barcode})
	}
	for _, m := range p.Media {
		v.Media = append(v.Media, MediaView{ID: m.MediaId, VariantID: m.VariantId, ObjectKey: m.ObjectKey,
			ContentType: m.ContentType, AltText: m.AltText, Position: m.Position})
	}
	for _, c := range p.Categories {
		v.Categories = append(v.Categories, CategoryView{ID: c.CategoryId, Path: c.Path, Name: c.Name})
	}
	return v
}
