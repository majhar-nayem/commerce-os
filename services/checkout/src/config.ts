// Configuration from the environment. Secrets (database URLs, tokens, keys) only ever come from here,
// and an invalid value is reported by its variable name, never echoed.

export type Mode = "all" | "api" | "worker";

export interface Key {
  /** Stored with what it sealed (key_ref), so keys can rotate; the first key is the current one. */
  ref: string;
  key: Buffer;
}

/** A service checkout calls: where it is and the token it accepts on its internal routes. */
export interface Dependency {
  url: string;
  token: string;
}

export interface Config {
  /** api: HTTP and the outbox relay; worker: the sweeper; all: both. */
  mode: Mode;
  /** Login in app_rw: all tenant work, under forced row-level security. */
  databaseURL: string;
  /** Login in svc_maintenance: the outbox relay and the sweeper's cross-tenant listing. */
  maintDatabaseURL: string;
  kafkaBrokers: string[];
  httpHost: string;
  httpPort: number;
  /** Sent by the edge with every /v1/storefront request; empty only with the insecure flag. */
  gatewayToken: string;
  /** Sent by payments on /internal routes; empty only with the insecure flag. */
  serviceToken: string;
  /** "redis" in production; "memory" only for development and tests. */
  cartStore: "redis" | "memory";
  redisURL: string;
  pricing: Dependency;
  inventory: Dependency;
  payments: Dependency;
  orders: Dependency;
  /** Seals contact details and gift-card codes at rest (AES-256-GCM), current first. */
  piiKeys: Key[];
  /** Derives the access token a guest presents for its checkout (HMAC-SHA256). */
  accessKey: Buffer;
  /** How long a checkout lives before the sweeper expires it. */
  checkoutTtlMs: number;
  /** Deadline of one call to another service. */
  callTimeoutMs: number;
  /** How long a driver holds a checkout; renewed by every write it makes. */
  leaseMs: number;
  sweepIntervalMs: number;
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

export function decodeKey(name: string, value: string): Buffer {
  const b = /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0 ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  // Length alone lets "aaaa…" through; random 32 bytes have ~25 distinct values, a pattern a handful.
  if (b.length !== 32 || new Set(b).size < 16) {
    throw new Error(`${name}: every key must be 32 random bytes, hex or base64`);
  }
  return b;
}

/** "ref=key,ref2=key2": the current key first, older ones after it for data sealed before a rotation. */
export function parseKeys(name: string, value: string): Key[] {
  const keys = value.split(",").map((part) => {
    const at = part.indexOf("=");
    const ref = part.slice(0, at).trim();
    if (at < 1 || !/^[a-z0-9:/._-]{1,100}$/.test(ref)) {
      throw new Error(`${name} must be ref=key pairs separated by commas, refs in [a-z0-9:/._-]`);
    }
    return { ref, key: decodeKey(name, part.slice(at + 1).trim()) };
  });
  if (new Set(keys.map((k) => k.ref)).size !== keys.length) {
    throw new Error(`${name} names one key ref twice`);
  }
  return keys;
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
  const local = env.NODE_ENV === "development" || env.NODE_ENV === "test";
  const insecure = get("CHECKOUT_INSECURE_NO_GATEWAY_TOKEN", "false") === "true";
  // Without the tokens anyone who reaches the port can act as the edge or as payments: only an
  // explicitly local NODE_ENV may run that way, not one that is merely unset or misspelt.
  if (insecure && !local) {
    throw new Error("CHECKOUT_INSECURE_NO_GATEWAY_TOKEN needs NODE_ENV=development or test");
  }
  const mode = get("CHECKOUT_MODE", "all");
  if (mode !== "all" && mode !== "api" && mode !== "worker") {
    throw new Error("CHECKOUT_MODE must be all, api or worker");
  }
  const port = Number(get("CHECKOUT_HTTP_PORT", "8080"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("CHECKOUT_HTTP_PORT must be a TCP port");
  }
  const token = (key: string, optional: boolean): string => {
    const v = optional ? get(key, "") : get(key);
    if (v !== "" && v.length < 32) {
      throw new Error(`${key} must be at least 32 characters`);
    }
    return v;
  };
  const gatewayToken = token("CHECKOUT_GATEWAY_TOKEN", insecure);
  const serviceToken = token("CHECKOUT_SERVICE_TOKEN", insecure);
  // One value for both would let anyone holding the edge's token act as payments.
  if (gatewayToken !== "" && gatewayToken === serviceToken) {
    throw new Error("CHECKOUT_GATEWAY_TOKEN and CHECKOUT_SERVICE_TOKEN must differ");
  }
  const cartStore = get("CHECKOUT_CART_STORE", "redis");
  if (cartStore !== "redis" && cartStore !== "memory") {
    throw new Error("CHECKOUT_CART_STORE must be redis or memory");
  }
  if (cartStore === "memory" && !local) {
    throw new Error("CHECKOUT_CART_STORE=memory needs NODE_ENV=development or test: carts would live in one process");
  }
  const dependency = (name: string): Dependency => {
    const url = get(`CHECKOUT_${name}_URL`);
    // No userinfo: the bearer token is the credential, and a password in a URL ends up in logs.
    if (!/^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(url)) {
      throw new Error(`CHECKOUT_${name}_URL must be an http(s) URL without credentials, query or fragment`);
    }
    return { url: url.replace(/\/+$/, ""), token: token(`CHECKOUT_${name}_TOKEN`, insecure) };
  };
  const ttl = parseDuration(get("CHECKOUT_TTL", "15m"));
  if (ttl < 300_000 || ttl > 3_600_000) {
    throw new Error("CHECKOUT_TTL must be between 5m and 60m");
  }
  const callTimeout = parseDuration(get("CHECKOUT_CALL_TIMEOUT", "5s"));
  if (callTimeout < 100 || callTimeout > 30_000) {
    throw new Error("CHECKOUT_CALL_TIMEOUT must be between 100ms and 30s");
  }
  const lease = parseDuration(get("CHECKOUT_LEASE", "30s"));
  // A driver makes at most one call between two writes, and every write renews the lease, so the
  // lease must outlast one call with room to spare.
  if (lease < 3 * callTimeout || lease > 300_000) {
    throw new Error("CHECKOUT_LEASE must be at least three call timeouts and at most 5m");
  }
  const sweep = parseDuration(get("CHECKOUT_SWEEP_INTERVAL", "5s"));
  if (sweep < 500 || sweep > 300_000) {
    throw new Error("CHECKOUT_SWEEP_INTERVAL must be between 500ms and 5m");
  }
  return {
    mode,
    databaseURL: get("CHECKOUT_DATABASE_URL"),
    maintDatabaseURL: get("CHECKOUT_MAINT_DATABASE_URL"),
    kafkaBrokers: get("CHECKOUT_KAFKA_BROKERS", "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
    // Without tokens the service trusts whoever reaches it, so by default only this machine can.
    httpHost: get("CHECKOUT_HTTP_HOST", insecure ? "127.0.0.1" : "0.0.0.0"),
    httpPort: port,
    gatewayToken,
    serviceToken,
    cartStore,
    redisURL: cartStore === "redis" ? get("CHECKOUT_REDIS_URL") : "",
    pricing: dependency("PRICING"),
    inventory: dependency("INVENTORY"),
    payments: dependency("PAYMENTS"),
    orders: dependency("ORDERS"),
    piiKeys: parseKeys("CHECKOUT_PII_KEYS", get("CHECKOUT_PII_KEYS")),
    accessKey: decodeKey("CHECKOUT_ACCESS_KEY", get("CHECKOUT_ACCESS_KEY")),
    checkoutTtlMs: ttl,
    callTimeoutMs: callTimeout,
    leaseMs: lease,
    sweepIntervalMs: sweep,
  };
}
