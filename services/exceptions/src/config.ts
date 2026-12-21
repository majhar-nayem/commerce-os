// Configuration from the environment. Secrets (database URLs, gateway tokens) only ever come from here.

export interface Config {
  /** Login in app_rw: all tenant work, under forced row-level security. */
  databaseURL: string;
  /** Login in svc_maintenance: the outbox relay and the saga sweeper's cross-tenant listing. */
  maintDatabaseURL: string;
  /** The object store shared with recon (the findings files). */
  objectDir: string;
  /** Empty disables the consumer and the outbox relay (API-only, for development). */
  kafkaBrokers: string[];
  httpHost: string;
  httpPort: number;
  /** Shared secret the gateway sends; empty only with insecureNoGatewayToken. */
  gatewayToken: string;
  reconURL: string;
  reconGatewayToken: string;
  /** How long an engine-effect resolution waits for a run that reflects its directive (S2: 30 min). */
  sagaDeadlineMs: number;
  sweepIntervalMs: number;
  findingsMaxBytes: number;
}

type Env = Record<string, string | undefined>;

/** Parses "250ms", "60s", "30m" or "2h" into milliseconds. */
export function parseDuration(s: string): number {
  const m = /^([1-9][0-9]{0,8})(ms|s|m|h)$/.exec(s);
  if (m === null) {
    throw new Error(`invalid duration ${JSON.stringify(s)}: use e.g. 500ms, 60s, 30m, 2h`);
  }
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as "ms" | "s" | "m" | "h"];
  return Number(m[1]) * unit;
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
  const insecure = get("EXCEPTIONS_INSECURE_NO_GATEWAY_TOKEN", "false") === "true";
  if (insecure && env.NODE_ENV === "production") {
    throw new Error("EXCEPTIONS_INSECURE_NO_GATEWAY_TOKEN is refused when NODE_ENV=production");
  }
  const gatewayToken = get("EXCEPTIONS_GATEWAY_TOKEN", insecure ? "" : undefined);
  const reconGatewayToken = get("EXCEPTIONS_RECON_GATEWAY_TOKEN", insecure ? "" : undefined);
  const port = Number(get("EXCEPTIONS_HTTP_PORT", "8080"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("EXCEPTIONS_HTTP_PORT must be a TCP port");
  }
  const maxBytes = Number(get("EXCEPTIONS_FINDINGS_MAX_BYTES", String(64 << 20)));
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("EXCEPTIONS_FINDINGS_MAX_BYTES must be a positive integer");
  }
  let reconURL: URL;
  try {
    reconURL = new URL(get("EXCEPTIONS_RECON_URL"));
  } catch {
    // Never echo the value: a URL may carry credentials.
    throw new Error("EXCEPTIONS_RECON_URL is not a valid URL");
  }
  if (reconURL.protocol !== "http:" && reconURL.protocol !== "https:") {
    throw new Error("EXCEPTIONS_RECON_URL must be an http(s) URL");
  }
  return {
    databaseURL: get("EXCEPTIONS_DATABASE_URL"),
    maintDatabaseURL: get("EXCEPTIONS_MAINT_DATABASE_URL"),
    objectDir: get("EXCEPTIONS_OBJECT_DIR"),
    kafkaBrokers: get("EXCEPTIONS_KAFKA_BROKERS", "")
      .split(",")
      .map((b) => b.trim())
      .filter((b) => b !== ""),
    httpHost: get("EXCEPTIONS_HTTP_HOST", "0.0.0.0"),
    httpPort: port,
    gatewayToken,
    reconURL: reconURL.toString().replace(/\/$/, ""),
    reconGatewayToken,
    sagaDeadlineMs: parseDuration(get("EXCEPTIONS_SAGA_DEADLINE", "30m")),
    sweepIntervalMs: parseDuration(get("EXCEPTIONS_SWEEP_INTERVAL", "5s")),
    findingsMaxBytes: maxBytes,
  };
}
