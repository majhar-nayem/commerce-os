// What the demo shop sells. Invented, like the shop: prices, stock and weights are examples.
// `cloth` is what the storefront draws a product with, as there are no photographs: a pattern, and
// colours, ground first, for each value of the colour option (or `any`).
const COTTON = "Machine wash cold with like colours. Line dry.";

export const CATEGORIES = [
  ["wear", "To wear"],
  ["wear.scarves", "Scarves and stoles"],
  ["home", "For the home"],
  ["home.table", "Table"],
  ["carry", "To carry"],
];

export const GOODS = [
  {
    handle: "gamcha", title: "Check gamcha", categories: ["wear"], tax_class: "standard", grams: 180, price: 35000,
    description: "The thin cotton cloth that does everything: towel, scarf, sun shade, bundle. Woven on a pit loom, soft from the first wash and softer every one after.",
    material: "100% cotton", made_in: "Tangail", care: COTTON, size: "75 × 160 cm",
    options: { Colour: ["Red", "Indigo", "Green"] }, stock: { Red: 40, Indigo: 24, Green: 6 },
    cloth: { pattern: "gamcha", colours: { Red: ["#b4232a", "#f3e7cf", "#1f2f55"], Indigo: ["#27407c", "#eef0e6", "#b4232a"], Green: ["#22694a", "#f3e7cf", "#c98a1b"] } },
  },
  {
    handle: "nakshi-kantha-throw", title: "Nakshi kantha throw", categories: ["home"], tax_class: "standard", grams: 1400, price: 680000,
    description: "Layers of old sari cotton held together by running stitch, the way worn cloth has always been given a second life. Every one took a few weeks and no two match.",
    material: "Reused cotton, cotton thread", made_in: "Jashore", care: "Hand wash cold. Dry flat, in shade.", size: "150 × 200 cm",
    options: { Colour: ["Natural", "Rust"] }, stock: { Natural: 3, Rust: 2 },
    cloth: { pattern: "kantha", colours: { Natural: ["#efe5d0", "#a5342b", "#2b4a78"], Rust: ["#a8492a", "#f1dfbd", "#26324f"] } },
  },
  {
    handle: "jamdani-scarf", title: "Jamdani scarf", categories: ["wear.scarves"], tax_class: "standard", grams: 90, price: 240000, was: 280000,
    description: "Motifs laid into the weft by hand while the cloth is on the loom, so they seem to float in it. Fine enough to read through.",
    material: "Cotton, 100 count", made_in: "Rupganj", care: "Hand wash cold. Cool iron.", size: "55 × 190 cm",
    options: { Colour: ["Ivory", "Night blue"] }, stock: { Ivory: 9, "Night blue": 0 },
    cloth: { pattern: "jamdani", colours: { Ivory: ["#f2ecdd", "#b08a3a", "#7c2f3b"], "Night blue": ["#1d2947", "#e6d9b4", "#c0563f"] } },
  },
  {
    handle: "tangail-saree", title: "Tangail cotton saree", categories: ["wear"], tax_class: "standard", grams: 480, price: 320000,
    description: "A crisp everyday cotton with a wide contrast border. Starched when it leaves the weaver; it relaxes after a day.",
    material: "100% cotton", made_in: "Tangail", care: COTTON, size: "5.5 m, blouse piece included",
    options: { Colour: ["Mustard", "Teal", "Madder"] }, stock: { Mustard: 7, Teal: 5, Madder: 8 },
    cloth: { pattern: "border", colours: { Mustard: ["#d59a21", "#7a1f2b", "#f4e9cf"], Teal: ["#1f6a70", "#c0392f", "#f2e4c4"], Madder: ["#9d2b32", "#1c2b4a", "#efd9a8"] } },
  },
  {
    handle: "khadi-stole", title: "Khadi stole", categories: ["wear.scarves"], tax_class: "standard", grams: 220, price: 115000,
    description: "Hand spun and hand woven, so the yarn is a little uneven and the cloth breathes. Undyed at the ends.",
    material: "Hand-spun cotton", made_in: "Cumilla", care: COTTON, size: "70 × 200 cm",
    options: { Colour: ["Charcoal", "Clay"] }, stock: { Charcoal: 14, Clay: 11 },
    cloth: { pattern: "slub", colours: { Charcoal: ["#3a3d42", "#5a5f66", "#d8cfbd"], Clay: ["#b5714c", "#c98b68", "#ecdfc8"] } },
  },
  {
    handle: "jute-market-bag", title: "Jute market bag", categories: ["carry"], tax_class: "standard", grams: 420, price: 65000,
    description: "Plain golden jute with cotton webbing handles stitched right around the base, so the seams never carry the weight.",
    material: "Jute, cotton handles", made_in: "Khulna", care: "Wipe clean. Keep dry.",
    options: { Size: ["Small", "Large"] }, prices: { Large: 85000 }, stock: { Small: 30, Large: 18 },
    cloth: { pattern: "jute", colours: { any: ["#c39a5b", "#a67c3f", "#5b2b22"] } },
  },
  {
    handle: "shital-pati-mat", title: "Shital pati mat", categories: ["home"], tax_class: "standard", grams: 1900, price: 290000,
    description: "The \"cool mat\" of the Sylhet wetlands, plaited from split murta cane. Smooth, and cool to lie on in April.",
    material: "Murta cane", made_in: "Sylhet", care: "Wipe with a damp cloth. Roll to store.",
    options: { Size: ["Single", "Double"] }, prices: { Double: 420000 }, stock: { Single: 4, Double: 3 },
    cloth: { pattern: "plait", colours: { any: ["#d9b978", "#b98a45", "#8c3b2a"] } },
  },
  {
    handle: "block-print-cushion", title: "Block-print cushion cover", categories: ["home"], tax_class: "standard", grams: 160, price: 78000,
    description: "Printed by hand with carved wooden blocks. Look closely and you can find where one block ends and the next begins.",
    material: "Cotton canvas", made_in: "Dhaka", care: COTTON,
    options: { Colour: ["Indigo", "Marigold"], Size: ["40 cm", "50 cm"] }, prices: { "50 cm": 95000 }, stock: { Indigo: 12, Marigold: 12 },
    cloth: { pattern: "block", colours: { Indigo: ["#eee6d3", "#2b4379", "#2b4379"], Marigold: ["#f1e6cd", "#cc7a16", "#8f2d2a"] } },
  },
  {
    handle: "monipuri-shawl", title: "Monipuri shawl", categories: ["wear.scarves"], tax_class: "standard", grams: 520, price: 190000,
    description: "Temple-spire borders from the back-strap looms of Moulvibazar, in a weight for the short winter.",
    material: "Cotton and acrylic", made_in: "Moulvibazar", care: "Hand wash cold.", size: "100 × 210 cm",
    options: { Colour: ["Black", "Maroon"] }, stock: { Black: 6, Maroon: 9 },
    cloth: { pattern: "temple", colours: { Black: ["#23242a", "#c33a32", "#e7c35a"], Maroon: ["#6f1f2e", "#e4b64c", "#f0e2c2"] } },
  },
  {
    handle: "lungi", title: "Fine check lungi", categories: ["wear"], tax_class: "standard", grams: 260, price: 72000,
    description: "Two-ply cotton that keeps its colour, stitched and ready to wear.",
    material: "100% cotton", made_in: "Pabna", care: COTTON, size: "115 cm × 2.4 m",
    options: { Colour: ["Blue", "Brown"] }, stock: { Blue: 22, Brown: 16 },
    cloth: { pattern: "check", colours: { Blue: ["#2f5d86", "#dfe6df", "#142238"], Brown: ["#6d4a34", "#e6d6b8", "#26190f"] } },
  },
  {
    handle: "table-napkins", title: "Table napkins, set of four", categories: ["home.table"], tax_class: "standard", grams: 200, price: 54000,
    description: "Heavy cotton with a woven stripe and a mitred hem. They get better with use, so use them.",
    material: "100% cotton", made_in: "Narsingdi", care: COTTON, size: "45 × 45 cm",
    options: {}, stock: { any: 25 },
    cloth: { pattern: "stripe", colours: { any: ["#f0e8d6", "#2d6a5a", "#c65a2e"] } },
  },
  {
    handle: "muslin-handkerchief", title: "Muslin handkerchief", categories: ["wear"], tax_class: "standard", grams: 20, price: 42000,
    description: "A small square of the revived fine muslin. The weaver makes a dozen a month, and they go.",
    material: "Phuti karpas cotton", made_in: "Sonargaon", care: "Hand wash cold.", size: "30 × 30 cm",
    options: {}, stock: { any: 0 },
    cloth: { pattern: "slub", colours: { any: ["#f4efe2", "#e6dcc4", "#c9b98f"] } },
  },
];

/** Every combination of a product's options, as catalog wants its variants. */
export function variantsOf(g) {
  const values = Object.values(g.options);
  const rows = values.reduce((acc, vs) => acc.flatMap((r) => vs.map((v) => [...r, v])), [[]]);
  return rows.map((option_values) => ({
    sku: [g.handle, ...option_values].join("-").toUpperCase().replace(/[^A-Z0-9]+/g, "-"),
    option_values,
    tax_class: g.tax_class,
    weight_grams: g.grams,
  }));
}
/** The price and stock of a variant: by whichever of its option values has one, else the product's. */
export const priceOf = (g, option_values) => option_values.map((v) => g.prices?.[v]).find((p) => p !== undefined) ?? g.price;
export const stockOf = (g, option_values) => [...option_values, "any"].map((v) => g.stock[v]).find((n) => n !== undefined) ?? 0;
