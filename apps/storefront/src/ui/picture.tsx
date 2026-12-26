import type { Product } from "@/lib/api";
import { clothOf } from "@/lib/cloth";
import { config } from "@/lib/config";
import { Cloth } from "./cloth";

/** The photograph of a product or of one variant, when there is one; else a drawing of its cloth. */
export function Picture({ product, variant, decorative = false }: { product: Product; variant?: Product["variants"][number] | undefined; decorative?: boolean }) {
  const base = config().mediaURL;
  const photo = product.media.find((m) => variant !== undefined && m.variant_id === variant.id) ?? product.media.find((m) => m.variant_id === undefined) ?? product.media[0];
  if (base !== undefined && photo !== undefined) {
    return <img src={`${base}/${photo.object_key.split("/").map(encodeURIComponent).join("/")}`} alt={decorative ? "" : photo.alt_text || product.title} loading="lazy" />;
  }
  const values = variant?.option_values ?? [];
  const alt = `Drawing of the cloth: ${product.title}${values.length === 0 ? "" : `, ${values.join(", ")}`}`;
  return <Cloth swatch={clothOf(product.attributes, values)} {...(decorative ? {} : { alt })} />;
}
