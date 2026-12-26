// Configuration from the environment. Secrets (client secret, session key, gateway tokens) only ever
// come from here.
import { SERVICES, type ServiceName } from "./routes.js";

export interface Upstream {
  url: string;
  gatewayToken: string;
}

export interface Config {
  httpHost: string;
  httpPort: number;
  /** The origin browsers use, e.g. https://console.example.com: callback, cookies and the origin check hang on it. */
  publicOrigin: string;
  /** Cookies carry Secure and the __Host- prefix; only http://localhost goes without. */
  secureCookies: boolean;
  redisURL: string;
  /** AES-256 key for what is kept in Redis. Changing it signs everybody out. */
  sessionKey: Buffer;
  sessionIdleMs: number;
  sessionMaxMs: number;
  oidc: { issuer: string; discoveryURL: string; clientID: string; clientSecret: string; scopes: string };
  platform: Upstream;
  /** The others, by name; one that is missing answers 503 on its routes. */
  upstreams: Partial<Record<ServiceName, Upstream>>;
  /** The console's built files; empty serves the API only. */
  staticDir: string;
  /** How many proxies in front of the edge append to X-Forwarded-For. */
  trustedProxies: number;
  maxUploadBytes: number;
  /** A storefront that shows it is believed about its shoppers' addresses; empty believes none. */
  storefrontToken: string;
  /** What one shopper's address may do in a minute. */
  shopperLimits: { starts: number; asks: number; signs: number };
}

type Env = Record<string, string | undefined>;

/** Parses "250ms", "60s", "30m" or "2h" into milliseconds. */
export function parseDuration(s: string): number {
  const m = /^([1-9][0-9]{0,8})(ms|s|m|h)$/.exec(s);
  if (m === null) {
    throw new Error(`invalid duration ${JSON.stringify(s)}: use e.g. 500ms, 60s, 30m, 2h`);
  }
  return Number(m[1]) * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as "ms" | "s" | "m" | "h"];
}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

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
  const int = (key: string, fallback: number, min: number, max: number): number => {
    const n = Number(get(key, String(fallback)));
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      throw new Error(`${key} must be a whole number from ${min} to ${max}`);
    }
    return n;
  };
  // Never echo a refused URL: it may carry credentials.
  const url = (key: string, fallback?: string): URL => {
    let u: URL;
    try {
      u = new URL(get(key, fallback));
    } catch (err) {
      if (err instanceof TypeError) {
        throw new Error(`${key} is not a valid URL`);
      }
      throw err;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new Error(`${key} must be an http(s) URL`);
    }
    return u;
  };

  const pub = url("EDGE_PUBLIC_URL");
  if (pub.pathname !== "/" || pub.search !== "" || pub.hash !== "" || pub.username !== "") {
    throw new Error("EDGE_PUBLIC_URL is an origin: scheme, host and port only");
  }
  const secure = pub.protocol === "https:";
  if (!secure && !LOCAL.has(pub.hostname)) {
    throw new Error("EDGE_PUBLIC_URL must be https, except on localhost");
  }

  const upstream = (name: string): Upstream => {
    const token = get(`EDGE_${name}_GATEWAY_TOKEN`);
    if (token.length < 32) {
      throw new Error(`EDGE_${name}_GATEWAY_TOKEN must be at least 32 characters`);
    }
    return { url: url(`EDGE_${name}_URL`).origin, gatewayToken: token };
  };
  const upstreams: Partial<Record<ServiceName, Upstream>> = {};
  for (const name of SERVICES) {
    if (name !== "platform" && (env[`EDGE_${name.toUpperCase()}_URL`] ?? "") !== "") {
      upstreams[name] = upstream(name.toUpperCase());
    }
  }

  const storefrontToken = get("EDGE_STOREFRONT_TOKEN", "");
  if (storefrontToken !== "" && storefrontToken.length < 32) {
    throw new Error("EDGE_STOREFRONT_TOKEN must be at least 32 characters");
  }

  const keyText = get("EDGE_SESSION_KEY");
  const sessionKey = /^[0-9a-fA-F]{64}$/.test(keyText) ? Buffer.from(keyText, "hex") : Buffer.from(keyText, "base64");
  if (sessionKey.length !== 32) {
    throw new Error("EDGE_SESSION_KEY must be 32 random bytes, in hex or base64");
  }
  url("EDGE_OIDC_ISSUER");
  const issuer = get("EDGE_OIDC_ISSUER"); // as written: a final slash is part of its name
  if (!issuer.startsWith("https:") && !LOCAL.has(new URL(issuer).hostname)) {
    throw new Error("EDGE_OIDC_ISSUER must be https, except on localhost");
  }
  const sessionIdleMs = parseDuration(get("EDGE_SESSION_IDLE", "1h"));
  const sessionMaxMs = parseDuration(get("EDGE_SESSION_MAX", "12h"));
  if (sessionIdleMs > sessionMaxMs) {
    throw new Error("EDGE_SESSION_IDLE cannot exceed EDGE_SESSION_MAX");
  }
  return {
    httpHost: get("EDGE_HTTP_HOST", "0.0.0.0"),
    httpPort: int("EDGE_HTTP_PORT", 8080, 1, 65535),
    publicOrigin: pub.origin,
    secureCookies: secure,
    redisURL: get("EDGE_REDIS_URL"),
    sessionKey,
    sessionIdleMs,
    sessionMaxMs,
    oidc: {
      issuer,
      discoveryURL: url("EDGE_OIDC_DISCOVERY_URL", `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`).href,
      clientID: get("EDGE_OIDC_CLIENT_ID"),
      clientSecret: get("EDGE_OIDC_CLIENT_SECRET"),
      scopes: get("EDGE_OIDC_SCOPES", "openid profile email"),
    },
    platform: upstream("PLATFORM"),
    upstreams,
    staticDir: get("EDGE_STATIC_DIR", ""),
    trustedProxies: int("EDGE_TRUSTED_PROXIES", 0, 0, 10),
    maxUploadBytes: int("EDGE_MAX_UPLOAD_BYTES", 257 << 20, 1, 2 ** 40),
    storefrontToken,
    shopperLimits: { starts: int("EDGE_SHOPPER_STARTS_PER_MINUTE", 30, 1, 1_000_000), asks: int("EDGE_SHOPPER_ASKS_PER_MINUTE", 300, 1, 1_000_000), signs: int("EDGE_SHOPPER_SIGN_INS_PER_MINUTE", 20, 1, 1_000_000) },
  };
}
