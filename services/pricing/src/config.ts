// Configuration from the environment. Secrets (database URLs, tokens, gift-card keys) only ever come
// from here, and an invalid value is reported by its variable name, never echoed.

export type Mode = "all" | "api" | "replica";

export interface GiftCardKey {
  /** Stored with each code so keys can rotate (code_key_ref); the first key is the current one. */
  ref: string;
  key: Buffer;
}

export interface Config {
  /** api: HTTP and the outbox relay; replica: the catalog.products.v1 consumer; all: both. */
  mode: Mode;
  /** Login in app_rw: all tenant work, under forced row-level security. */
  databaseURL: string;
  /** Login in svc_maintenance: the outbox relay. */
  maintDatabaseURL: string;
  kafkaBrokers: string[];
  httpHost: string;
  httpPort: number;
  /** Sent by the edge with every /v1 request; empty only with the insecure flag. */
  gatewayToken: string;
  /** Sent by checkout and orders on /internal routes; empty only with the insecure flag. */
  serviceToken: string;
  /** HMAC keys for gift-card codes, current first. In production these come from the KMS. */
  giftCardKeys: GiftCardKey[];
  quoteTtlMs: number;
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
  if (b.length < 32 || new Set(b).size < 16) {
    throw new Error(`${name}: every key must be at least 32 random bytes, hex or base64`);
  }
  return b;
}

/** "ref=key,ref2=key2": the current key first, older ones after it for codes issued before a rotation. */
export function parseGiftCardKeys(name: string, value: string): GiftCardKey[] {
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
  const insecure = get("PRICING_INSECURE_NO_GATEWAY_TOKEN", "false") === "true";
  // Without the tokens anyone who reaches the port can claim any identity or act as checkout: only an
  // explicitly local NODE_ENV may run that way, not one that is merely unset or misspelt.
  if (insecure && env.NODE_ENV !== "development" && env.NODE_ENV !== "test") {
    throw new Error("PRICING_INSECURE_NO_GATEWAY_TOKEN needs NODE_ENV=development or test");
  }
  const mode = get("PRICING_MODE", "all");
  if (mode !== "all" && mode !== "api" && mode !== "replica") {
    throw new Error("PRICING_MODE must be all, api or replica");
  }
  const kafkaBrokers = get("PRICING_KAFKA_BROKERS", "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (mode === "replica" && kafkaBrokers.length === 0) {
    throw new Error("PRICING_KAFKA_BROKERS is required when PRICING_MODE=replica");
  }
  const port = Number(get("PRICING_HTTP_PORT", "8080"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PRICING_HTTP_PORT must be a TCP port");
  }
  const token = (key: string): string => {
    const v = insecure ? get(key, "") : get(key);
    if (v !== "" && v.length < 32) {
      throw new Error(`${key} must be at least 32 characters`);
    }
    return v;
  };
  const gatewayToken = token("PRICING_GATEWAY_TOKEN");
  const serviceToken = token("PRICING_SERVICE_TOKEN");
  // One value for both would let anyone holding the edge's token act as checkout.
  if (gatewayToken !== "" && gatewayToken === serviceToken) {
    throw new Error("PRICING_GATEWAY_TOKEN and PRICING_SERVICE_TOKEN must differ");
  }
  const ttl = parseDuration(get("PRICING_QUOTE_TTL", "15m"));
  if (ttl < 60_000 || ttl > 86_400_000) {
    throw new Error("PRICING_QUOTE_TTL must be between 1m and 24h");
  }
  return {
    mode,
    databaseURL: get("PRICING_DATABASE_URL"),
    maintDatabaseURL: get("PRICING_MAINT_DATABASE_URL"),
    kafkaBrokers,
    // Without tokens the service trusts whoever reaches it, so by default only this machine can.
    httpHost: get("PRICING_HTTP_HOST", insecure ? "127.0.0.1" : "0.0.0.0"),
    httpPort: port,
    gatewayToken,
    serviceToken,
    giftCardKeys: parseGiftCardKeys("PRICING_GIFT_CARD_KEYS", get("PRICING_GIFT_CARD_KEYS")),
    quoteTtlMs: ttl,
  };
}
