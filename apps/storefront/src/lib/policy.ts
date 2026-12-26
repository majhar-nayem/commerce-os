export interface PolicyInput {
  nonce: string;
  stripeJS: string;
  mediaURL: string | undefined;
  dev: boolean;
}

/** Scripts from here and from the payment provider only; the card form is the provider's, in its frame. */
export function policy({ nonce, stripeJS, mediaURL, dev }: PolicyInput): string {
  const provider = new URL(stripeJS).origin;
  const real = provider === "https://js.stripe.com";
  const list = (...xs: (string | undefined | false)[]) => xs.filter((x) => typeof x === "string").join(" ");
  return [
    "default-src 'none'",
    list("script-src 'self'", `'nonce-${nonce}'`, provider, dev && "'unsafe-eval'"),
    "style-src 'self' 'unsafe-inline'",
    list("img-src 'self' data:", mediaURL && new URL(mediaURL).origin, real && "https://*.stripe.com"),
    "font-src 'self'",
    list("connect-src 'self'", real && "https://api.stripe.com"),
    list("frame-src", provider, real && "https://*.js.stripe.com", real && "https://hooks.stripe.com"),
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
