// Configuration from the environment. Secrets (database URLs, tokens, the API-key pepper) only ever
// come from here, and an invalid value is reported by its variable name, never echoed.

import type { WrappingKey } from "./customers/crypto.js";

export type Mode = "all" | "api" | "audit-writer";

/** What shoppers' accounts need (WF-20). */
export interface CustomerConfig {
  /** Wrap each customer's own key; the first is used for new ones. */
  keys: WrappingKey[];
  /** Makes the emailed links and the HMACs of tried addresses. A new one ends every link still out. */
  linkKey: Buffer;
  /** What dispatcher shows to be told an address and its link. Whoever has it can open accounts. */
  dispatcherToken: string;
  sessionTtlMs: number;
  linkTtlMs: number;
}

export interface Config {
  mode: Mode;
  /** Login in app_rw: all tenant work, under forced row-level security. */
  databaseURL: string;
  /** Login in svc_maintenance: the outbox relay. */
  maintDatabaseURL: string;
  /** Empty disables the relay and the audit writer's consumer (API only, for development). */
  kafkaBrokers: string[];
  httpHost: string;
  httpPort: number;
  /** Shared secret the edge sends with every request; empty only with the insecure flag. */
  gatewayToken: string;
  /** Creates tenants at any time (WF-02 A1); empty: no operator API beyond the bootstrap token. */
  operatorToken: string;
  /** Creates the first tenant, once (WF-02); empty: none is accepted. */
  bootstrapToken: string;
  /** Accept the bootstrap token again after the first tenant (WF-02 step 4 "unless re-enabled"). */
  bootstrapReenabled: boolean;
  /** HMAC key for API-key secrets: 32+ random bytes, hex or base64. */
  apiKeyPepper: Buffer;
  /** The middle segment of new API-key prefixes: cos_<env>_xxxxxxxx. */
  apiKeyEnv: string;
  oidc:
    | {
        issuer: string;
        audience: string;
        jwksURL: string;
        /** "required": accepting an invitation needs the token's verified e-mail to be the invited one. */
        invitationEmail: "required" | "off";
      }
    | undefined;
  invitationTtlMs: number;
  /** Undefined: this installation has no shoppers' accounts, and their routes answer 503. */
  customers: CustomerConfig | undefined;
}

type Env = Record<string, string | undefined>;

/** Parses "250ms", "60s", "30m", "2h" or "3d" into milliseconds. */
export function parseDuration(s: string): number {
  const m = /^([1-9][0-9]{0,8})(ms|s|m|h|d)$/.exec(s);
  if (m === null) {
    throw new Error(`invalid duration ${JSON.stringify(s)}: use e.g. 500ms, 60s, 30m, 72h, 3d`);
  }
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "ms" | "s" | "m" | "h" | "d"];
  return Number(m[1]) * unit;
}

function decodeKey(name: string, value: string): Buffer {
  const b = /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0 ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (b.length < 32) {
    throw new Error(`${name} must be at least 32 random bytes, hex or base64`);
  }
  return b;
}

function webURL(name: string, value: string, allowHttp: boolean): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) {
    throw new Error(`${name} must be an https URL`);
  }
  return u.toString().replace(/\/$/, "");
}

export function loadConfig(env: Env = process.env): Config {
  const get = (key: string, fallback?: string): string => {
    const v = env[key];
    if (v !== undefined && v !== "") {
      return v;
    }
    if (fallback === undefined) {
      throw new Error(`${key} is required`);
    }
    return fallback;
  };
  const production = env.NODE_ENV === "production";
  const insecure = get("PLATFORM_INSECURE_NO_GATEWAY_TOKEN", "false") === "true";
  // Without the gateway token anyone who reaches the port can claim any identity: only an
  // explicitly local NODE_ENV may run that way, not one that is merely unset or misspelt.
  if (insecure && env.NODE_ENV !== "development" && env.NODE_ENV !== "test") {
    throw new Error("PLATFORM_INSECURE_NO_GATEWAY_TOKEN needs NODE_ENV=development or test");
  }
  const mode = get("PLATFORM_MODE", "all");
  if (mode !== "all" && mode !== "api" && mode !== "audit-writer") {
    throw new Error("PLATFORM_MODE must be all, api or audit-writer");
  }
  const kafkaBrokers = get("PLATFORM_KAFKA_BROKERS", "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (mode === "audit-writer" && kafkaBrokers.length === 0) {
    // A writer with nothing to consume would idle unnoticed.
    throw new Error("PLATFORM_KAFKA_BROKERS is required when PLATFORM_MODE=audit-writer");
  }
  const port = Number(get("PLATFORM_HTTP_PORT", "8080"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PLATFORM_HTTP_PORT must be a TCP port");
  }
  const apiKeyEnv = get("PLATFORM_API_KEY_ENV", "live");
  if (!/^[a-z]{2,10}$/.test(apiKeyEnv)) {
    throw new Error("PLATFORM_API_KEY_ENV must be 2-10 lowercase letters, e.g. live or test");
  }
  const secret = (key: string): string => {
    const v = get(key, "");
    if (v !== "" && v.length < 32) {
      throw new Error(`${key} must be at least 32 characters`);
    }
    return v;
  };
  const gatewayToken = insecure ? secret("PLATFORM_GATEWAY_TOKEN") : get("PLATFORM_GATEWAY_TOKEN");
  if (!insecure && gatewayToken.length < 32) {
    throw new Error("PLATFORM_GATEWAY_TOKEN must be at least 32 characters");
  }
  // Each token grants something different; one value for two would merge them.
  const tokens = [gatewayToken, get("PLATFORM_OPERATOR_TOKEN", ""), get("PLATFORM_BOOTSTRAP_TOKEN", ""), get("PLATFORM_DISPATCHER_TOKEN", "")].filter((t) => t !== "");
  if (new Set(tokens).size !== tokens.length) {
    throw new Error("PLATFORM_GATEWAY_TOKEN, PLATFORM_OPERATOR_TOKEN, PLATFORM_BOOTSTRAP_TOKEN and PLATFORM_DISPATCHER_TOKEN must differ");
  }
  // A development OIDC provider on localhost may be plain http; production may not.
  const issuer = get("PLATFORM_OIDC_ISSUER", "");
  let oidc: Config["oidc"];
  if (issuer !== "") {
    const base = webURL("PLATFORM_OIDC_ISSUER", issuer, !production);
    // Some providers put no e-mail in access tokens; switching the check off is a deliberate choice.
    const invitationEmail = get("PLATFORM_OIDC_INVITATION_EMAIL", "required");
    if (invitationEmail !== "required" && invitationEmail !== "off") {
      throw new Error("PLATFORM_OIDC_INVITATION_EMAIL must be required or off");
    }
    oidc = {
      // The token's iss claim must equal the configured issuer exactly, as the provider writes it.
      issuer,
      audience: get("PLATFORM_OIDC_AUDIENCE"),
      jwksURL: webURL("PLATFORM_OIDC_JWKS_URL", get("PLATFORM_OIDC_JWKS_URL", `${base}/.well-known/jwks.json`), !production),
      invitationEmail,
    };
  }
  let customers: CustomerConfig | undefined;
  if (get("PLATFORM_CUSTOMER_KEYS", "") !== "") {
    const dispatcherToken = secret("PLATFORM_DISPATCHER_TOKEN");
    if (dispatcherToken === "") {
      throw new Error("PLATFORM_DISPATCHER_TOKEN is required with PLATFORM_CUSTOMER_KEYS");
    }
    const keys = get("PLATFORM_CUSTOMER_KEYS")
      .split(",")
      .map((entry) => {
        const m = /^\s*([a-z0-9_-]{1,40})=([0-9a-fA-F]{64})\s*$/.exec(entry);
        if (m === null) {
          throw new Error("PLATFORM_CUSTOMER_KEYS must be ref=<64 hex digits>, separated by commas, the current key first");
        }
        return { ref: m[1] as string, key: Buffer.from(m[2] as string, "hex") };
      });
    if (new Set(keys.map((k) => k.ref)).size !== keys.length) {
      throw new Error("PLATFORM_CUSTOMER_KEYS names a key twice");
    }
    customers = {
      keys,
      linkKey: decodeKey("PLATFORM_CUSTOMER_LINK_KEY", get("PLATFORM_CUSTOMER_LINK_KEY")),
      dispatcherToken,
      sessionTtlMs: parseDuration(get("PLATFORM_CUSTOMER_SESSION_TTL", "30d")),
      linkTtlMs: parseDuration(get("PLATFORM_CUSTOMER_LINK_TTL", "30m")),
    };
    if (customers.sessionTtlMs > 400 * 86_400_000 || customers.linkTtlMs > 86_400_000) {
      throw new Error("PLATFORM_CUSTOMER_SESSION_TTL is at most 400d and PLATFORM_CUSTOMER_LINK_TTL at most 24h");
    }
  }
  return {
    mode,
    databaseURL: get("PLATFORM_DATABASE_URL"),
    maintDatabaseURL: get("PLATFORM_MAINT_DATABASE_URL"),
    kafkaBrokers,
    httpHost: get("PLATFORM_HTTP_HOST", "0.0.0.0"),
    httpPort: port,
    gatewayToken,
    operatorToken: secret("PLATFORM_OPERATOR_TOKEN"),
    bootstrapToken: secret("PLATFORM_BOOTSTRAP_TOKEN"),
    bootstrapReenabled: get("PLATFORM_BOOTSTRAP_REENABLED", "false") === "true",
    apiKeyPepper: decodeKey("PLATFORM_API_KEY_PEPPER", get("PLATFORM_API_KEY_PEPPER")),
    apiKeyEnv,
    oidc,
    invitationTtlMs: parseDuration(get("PLATFORM_INVITATION_TTL", "72h")),
    customers,
  };
}
