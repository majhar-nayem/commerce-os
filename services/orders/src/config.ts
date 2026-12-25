// Configuration from the environment. Secrets (database URLs, tokens, keys) only ever come from here,
// and an invalid value is reported by its variable name, never echoed.

export type Mode = "all" | "api" | "worker";

export interface Key {
  /** Stored with what it sealed (key_ref), so keys can rotate; the first key is the current one. */
  ref: string;
  key: Buffer;
}

/** A service orders calls: where it is and the token it accepts on its internal routes. */
export interface Dependency {
  url: string;
  token: string;
}

export interface Config {
  /** api: HTTP and the outbox relay; worker: the consumers and the task worker; all: both. */
  mode: Mode;
  /** Login in app_rw: all tenant work, under forced row-level security. */
  databaseURL: string;
  /** Login in svc_maintenance: the outbox relay and the worker's cross-tenant listing. */
  maintDatabaseURL: string;
  kafkaBrokers: string[];
  httpHost: string;
  httpPort: number;
  /** Sent by the edge with every /v1 request; empty only with the insecure flag. */
  gatewayToken: string;
  /** Sent by other services on /internal routes; empty only with the insecure flag. */
  serviceToken: string;
  pricing: Dependency;
  inventory: Dependency;
  payments: Dependency;
  /** Seals the contact at rest (AES-256-GCM), current first. */
  piiKeys: Key[];
  /** How long after the last parcel items can come back; the order completes when it closes. */
  returnWindowMs: number;
  /** Deadline of one call to another service. */
  callTimeoutMs: number;
  /** How often the worker looks for due tasks. */
  workIntervalMs: number;
  /** The first retry of a task; it doubles up to ten minutes. */
  retryBaseMs: number;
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
  const insecure = get("ORDERS_INSECURE_NO_GATEWAY_TOKEN", "false") === "true";
  // Without the tokens anyone who reaches the port can act as the edge or as checkout: only an explicitly
  // local NODE_ENV may run that way, not one that is merely unset or misspelt.
  if (insecure && !local) {
    throw new Error("ORDERS_INSECURE_NO_GATEWAY_TOKEN needs NODE_ENV=development or test");
  }
  const mode = get("ORDERS_MODE", "all");
  if (mode !== "all" && mode !== "api" && mode !== "worker") {
    throw new Error("ORDERS_MODE must be all, api or worker");
  }
  const port = Number(get("ORDERS_HTTP_PORT", "8080"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("ORDERS_HTTP_PORT must be a TCP port");
  }
  const token = (key: string): string => {
    const v = insecure ? get(key, "") : get(key);
    if (v !== "" && v.length < 32) {
      throw new Error(`${key} must be at least 32 characters`);
    }
    return v;
  };
  const gatewayToken = token("ORDERS_GATEWAY_TOKEN");
  const serviceToken = token("ORDERS_SERVICE_TOKEN");
  // One value for both would let anyone holding the edge's token place orders as checkout.
  if (gatewayToken !== "" && gatewayToken === serviceToken) {
    throw new Error("ORDERS_GATEWAY_TOKEN and ORDERS_SERVICE_TOKEN must differ");
  }
  const dependency = (name: string): Dependency => {
    const url = get(`ORDERS_${name}_URL`);
    // No userinfo: the bearer token is the credential, and a password in a URL ends up in logs.
    if (!/^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(url)) {
      throw new Error(`ORDERS_${name}_URL must be an http(s) URL without credentials, query or fragment`);
    }
    return { url: url.replace(/\/+$/, ""), token: token(`ORDERS_${name}_TOKEN`) };
  };
  const duration = (key: string, fallback: string, min: number, max: number): number => {
    const v = parseDuration(get(key, fallback));
    if (v < min || v > max) {
      throw new Error(`${key} must be between ${min}ms and ${max}ms`);
    }
    return v;
  };
  return {
    mode,
    databaseURL: get("ORDERS_DATABASE_URL"),
    maintDatabaseURL: get("ORDERS_MAINT_DATABASE_URL"),
    kafkaBrokers: get("ORDERS_KAFKA_BROKERS", "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
    // Without tokens the service trusts whoever reaches it, so by default only this machine can.
    httpHost: get("ORDERS_HTTP_HOST", insecure ? "127.0.0.1" : "0.0.0.0"),
    httpPort: port,
    gatewayToken,
    serviceToken,
    pricing: dependency("PRICING"),
    inventory: dependency("INVENTORY"),
    payments: dependency("PAYMENTS"),
    piiKeys: parseKeys("ORDERS_PII_KEYS", get("ORDERS_PII_KEYS")),
    returnWindowMs: duration("ORDERS_RETURN_WINDOW", "30d", 60_000, 366 * 86_400_000),
    callTimeoutMs: duration("ORDERS_CALL_TIMEOUT", "5s", 100, 30_000),
    workIntervalMs: duration("ORDERS_WORK_INTERVAL", "1s", 100, 60_000),
    retryBaseMs: duration("ORDERS_RETRY_BASE", "2s", 1, 60_000),
  };
}
