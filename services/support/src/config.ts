// Configuration from the environment. Secrets (database URLs, tokens, keys) only ever come from here,
// and an invalid value is reported by its variable name, never echoed.

export type Mode = "all" | "api" | "worker";

export interface Key {
  /** Stored with what it sealed (key_ref), so keys can rotate; the first key is the current one. */
  ref: string;
  key: Buffer;
}

/** A service support calls: where it is and the token it accepts. */
export interface Dependency {
  url: string;
  token: string;
}

export interface Config {
  /** api: HTTP, inbound mail and the outbox relay; worker: the consumer, timers and deliveries; all: both. */
  mode: Mode;
  /** Login in app_rw: all tenant work, under forced row-level security. */
  databaseURL: string;
  /** Login in svc_maintenance: the outbox relay, the worker's cross-tenant listing, the mailbox lookup. */
  maintDatabaseURL: string;
  kafkaBrokers: string[];
  httpHost: string;
  httpPort: number;
  /** Inbound mail has its own port, so exposing it to the mail provider exposes nothing else. 0: not served. */
  mailPort: number;
  /** Sent by the edge with every /v1 request; empty only with the insecure flag. */
  gatewayToken: string;
  /** Sent by other services on /internal routes; empty only with the insecure flag. */
  serviceToken: string;
  orders: Dependency;
  payments: Dependency;
  /** Optional: without them the evidence panel says they are not connected. */
  fulfilment: Dependency | undefined;
  /** Read as the person who looks, so its token is the one the edge sends (exceptions' gateway token). */
  exceptions: Dependency | undefined;
  /** Optional: without it nobody is offered a draft, and all else works. */
  ai: Dependency | undefined;
  /** Seals subjects, bodies and addresses at rest (AES-256-GCM), current first. */
  piiKeys: Key[];
  /** Keyed hashes: email lookup, Message-IDs, reply addresses and satisfaction links. Changing it breaks all of them. */
  lookupKey: Buffer;
  /** Domain of the mailboxes support makes and of the reply addresses. */
  mailDomain: string;
  /** Signs what the sandbox mail provider delivers. Undefined: inbound mail is refused. */
  sandboxMailSecret: string | undefined;
  /** Deadline of one call to another service. */
  callTimeoutMs: number;
  /**
   * Deadline of one request for help from ai, which stops by itself after 30 s of thinking and its last
   * read. Giving up earlier would leave the tenant paying for an answer nobody sees.
   */
  aiTimeoutMs: number;
  /** How often the worker looks for due timers and deliveries. */
  workIntervalMs: number;
  /** The first retry of a delivery; it doubles up to ten minutes. */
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
  const insecure = get("SUPPORT_INSECURE_NO_GATEWAY_TOKEN", "false") === "true";
  // Without the tokens anyone who reaches the port can act as the edge or as another service: only an
  // explicitly local NODE_ENV may run that way, not one that is merely unset or misspelt.
  if (insecure && !local) {
    throw new Error("SUPPORT_INSECURE_NO_GATEWAY_TOKEN needs NODE_ENV=development or test");
  }
  const mode = get("SUPPORT_MODE", "all");
  if (mode !== "all" && mode !== "api" && mode !== "worker") {
    throw new Error("SUPPORT_MODE must be all, api or worker");
  }
  const port = (key: string, fallback: string, min: number): number => {
    const n = Number(get(key, fallback));
    if (!Number.isInteger(n) || n < min || n > 65535) {
      throw new Error(`${key} must be a TCP port`);
    }
    return n;
  };
  const token = (key: string): string => {
    const v = insecure ? get(key, "") : get(key);
    if (v !== "" && v.length < 32) {
      throw new Error(`${key} must be at least 32 characters`);
    }
    return v;
  };
  const gatewayToken = token("SUPPORT_GATEWAY_TOKEN");
  const serviceToken = token("SUPPORT_SERVICE_TOKEN");
  if (gatewayToken !== "" && gatewayToken === serviceToken) {
    throw new Error("SUPPORT_GATEWAY_TOKEN and SUPPORT_SERVICE_TOKEN must differ");
  }
  const dependency = (name: string): Dependency => {
    const url = get(`SUPPORT_${name}_URL`);
    // No userinfo: the bearer token is the credential, and a password in a URL ends up in logs.
    if (!/^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(url)) {
      throw new Error(`SUPPORT_${name}_URL must be an http(s) URL without credentials, query or fragment`);
    }
    return { url: url.replace(/\/+$/, ""), token: token(`SUPPORT_${name}_TOKEN`) };
  };
  const optional = (name: string) => (get(`SUPPORT_${name}_URL`, "") === "" ? undefined : dependency(name));
  const duration = (key: string, fallback: string, min: number, max: number): number => {
    const v = parseDuration(get(key, fallback));
    if (v < min || v > max) {
      throw new Error(`${key} must be between ${min}ms and ${max}ms`);
    }
    return v;
  };
  const mailDomain = get("SUPPORT_MAIL_DOMAIN").toLowerCase();
  if (!/^(?=.{4,190}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(mailDomain)) {
    throw new Error("SUPPORT_MAIL_DOMAIN must be a domain name");
  }
  const provider = get("SUPPORT_MAIL_PROVIDER", "sandbox");
  if (provider !== "sandbox") {
    throw new Error("SUPPORT_MAIL_PROVIDER: only sandbox exists, which records replies and sends nothing");
  }
  const sandboxMailSecret = get("SUPPORT_SANDBOX_MAIL_SECRET", "");
  if (sandboxMailSecret !== "" && sandboxMailSecret.length < 32) {
    throw new Error("SUPPORT_SANDBOX_MAIL_SECRET must be at least 32 characters");
  }
  const httpPort = port("SUPPORT_HTTP_PORT", "8080", 1);
  const mailPort = port("SUPPORT_MAIL_PORT", "8081", 0);
  if (httpPort === mailPort) {
    throw new Error("SUPPORT_HTTP_PORT and SUPPORT_MAIL_PORT must differ");
  }
  return {
    mode,
    databaseURL: get("SUPPORT_DATABASE_URL"),
    maintDatabaseURL: get("SUPPORT_MAINT_DATABASE_URL"),
    kafkaBrokers: get("SUPPORT_KAFKA_BROKERS", "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
    // Without tokens the service trusts whoever reaches it, so by default only this machine can.
    httpHost: get("SUPPORT_HTTP_HOST", insecure ? "127.0.0.1" : "0.0.0.0"),
    httpPort,
    mailPort,
    gatewayToken,
    serviceToken,
    orders: dependency("ORDERS"),
    payments: dependency("PAYMENTS"),
    fulfilment: optional("FULFILMENT"),
    exceptions: optional("EXCEPTIONS"),
    ai: optional("AI"),
    piiKeys: parseKeys("SUPPORT_PII_KEYS", get("SUPPORT_PII_KEYS")),
    lookupKey: decodeKey("SUPPORT_LOOKUP_KEY", get("SUPPORT_LOOKUP_KEY")),
    mailDomain,
    sandboxMailSecret: sandboxMailSecret === "" ? undefined : sandboxMailSecret,
    callTimeoutMs: duration("SUPPORT_CALL_TIMEOUT", "1500ms", 100, 30_000),
    aiTimeoutMs: duration("SUPPORT_AI_TIMEOUT", "50s", 100, 120_000),
    workIntervalMs: duration("SUPPORT_WORK_INTERVAL", "1s", 100, 60_000),
    retryBaseMs: duration("SUPPORT_RETRY_BASE", "2s", 1, 60_000),
  };
}
