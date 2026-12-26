// The content security policy, with a new nonce for every page.
import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { config as settings } from "./lib/config";
import { policy } from "./lib/policy";

export function proxy(request: NextRequest): NextResponse {
  const nonce = randomBytes(16).toString("base64");
  const s = settings();
  const csp = policy({ nonce, stripeJS: s.stripeJS, mediaURL: s.mediaURL, dev: process.env.NODE_ENV === "development" });
  const headers = new Headers(request.headers);
  headers.set("content-security-policy", csp); // Next puts the nonce it finds here on its own scripts
  headers.set("x-nonce", nonce);
  headers.set("x-path", request.nextUrl.pathname + request.nextUrl.search); // for coming back after signing in
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("content-security-policy", csp);
  res.headers.set("referrer-policy", "same-origin"); // the way back from a payment has its secret in the address
  res.headers.set("x-content-type-options", "nosniff");
  res.headers.set("permissions-policy", "camera=(), geolocation=(), microphone=()");
  if (s.secure) res.headers.set("strict-transport-security", "max-age=31536000");
  return res;
}

export const config = { matcher: ["/((?!_next/static|healthz).*)"] };
