// Settings, read once at the first request: `next build` runs this code without any.
import "server-only";
import { z } from "zod";

const Url = z.url({ protocol: /^https?$/ }).transform((u) => u.replace(/\/+$/, ""));

const Env = z.object({
  STOREFRONT_EDGE_URL: Url,
  /** Makes the edge believe this storefront when it says which shopper asks (EDGE_STOREFRONT_TOKEN). */
  STOREFRONT_EDGE_TOKEN: z.string().min(32).optional(),
  /** How many proxies in front append to X-Forwarded-For; with none, nobody can say who a shopper is. */
  STOREFRONT_TRUSTED_PROXIES: z.coerce.number().int().min(0).max(10).default(0),
  STOREFRONT_SHOP: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  /** Where shoppers reach this storefront: cookies are Secure when it is https. */
  STOREFRONT_PUBLIC_URL: Url,
  STOREFRONT_STRIPE_JS_URL: z.url({ protocol: /^https?$/ }).default("https://js.stripe.com/v3/"),
  STOREFRONT_STRIPE_PUBLISHABLE_KEY: z.string().regex(/^pk_/, "must be the publishable key, never the secret one"),
  STOREFRONT_MEDIA_URL: Url.optional(),
  STOREFRONT_COUNTRIES: z
    .string()
    .default("BD")
    .transform((s) => s.split(",").map((c) => c.trim()))
    .pipe(z.array(z.string().regex(/^[A-Z]{2}$/)).min(1)),
  STOREFRONT_LOCALE: z.string().default("en-BD"),
  /** Orders are dated by the shop's clock. */
  STOREFRONT_TIME_ZONE: z
    .string()
    .default("Asia/Dhaka")
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, "must be a time zone, like Asia/Dhaka"),
  /** One line above the goods on the front page; without it, the shop's name. */
  STOREFRONT_TAGLINE: z.string().max(120).optional(),
});

export interface Config {
  edgeURL: string;
  edgeToken: string | undefined;
  trustedProxies: number;
  shop: string;
  publicURL: string;
  secure: boolean;
  stripeJS: string;
  stripeKey: string;
  mediaURL: string | undefined;
  countries: string[];
  locale: string;
  timeZone: string;
  tagline: string | undefined;
}

export function read(env: Record<string, string | undefined>): Config {
  const r = Env.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!r.success) {
    throw new Error(`storefront settings: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  }
  const e = r.data;
  return {
    edgeURL: e.STOREFRONT_EDGE_URL,
    edgeToken: e.STOREFRONT_EDGE_TOKEN,
    trustedProxies: e.STOREFRONT_TRUSTED_PROXIES,
    shop: e.STOREFRONT_SHOP,
    publicURL: e.STOREFRONT_PUBLIC_URL,
    secure: e.STOREFRONT_PUBLIC_URL.startsWith("https:"),
    stripeJS: e.STOREFRONT_STRIPE_JS_URL,
    stripeKey: e.STOREFRONT_STRIPE_PUBLISHABLE_KEY,
    mediaURL: e.STOREFRONT_MEDIA_URL,
    countries: e.STOREFRONT_COUNTRIES,
    locale: e.STOREFRONT_LOCALE,
    timeZone: e.STOREFRONT_TIME_ZONE,
    tagline: e.STOREFRONT_TAGLINE,
  };
}

let once: Config | undefined;
export function config(): Config {
  if (once === undefined) {
    once = read(process.env);
    if (once.edgeToken === undefined) {
      console.warn("STOREFRONT_EDGE_TOKEN is not set: to the edge all shoppers are one, and share one shopper's limits");
    }
  }
  return once;
}
