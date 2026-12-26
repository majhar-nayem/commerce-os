// Who is signed in, kept in Redis so any replica can answer and signing out ends the session
// everywhere. The browser holds a random id only; Redis holds that id's hash as the key and the
// tokens encrypted under a key it never sees, so a copy of Redis signs nobody in.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { RedisClientType } from "redis";
import { Problem } from "./problem.js";

export interface Tokens {
  access: string;
  refresh: string | null;
  id: string | null;
  /** When the access token stops working, in ms since the epoch. */
  expiresAt: number;
}

export interface Session extends Tokens {
  createdAt: number;
}

/** What must survive the trip to the identity provider and back. */
export interface Attempt {
  verifier: string;
  nonce: string;
  returnTo: string;
  /** Ties the answer to the browser that asked: the value of its attempt cookie. */
  browser: string;
}

/** Renews tokens; undefined when the provider says the sign-in is over. */
export type Renew = (refreshToken: string) => Promise<Tokens | undefined>;

const ATTEMPT_TTL_MS = 10 * 60_000;
/** Renew this long before the token ends, so that it does not end on the way to a service. */
const EARLY_MS = 30_000;
const LOCK_MS = 15_000;

export const newID = (): string => randomBytes(32).toString("base64url");

const sessionKey = (id: string): string => `edge:session:${createHash("sha256").update(id).digest("base64url")}`;
const attemptKey = (state: string): string => `edge:attempt:${createHash("sha256").update(state).digest("base64url")}`;

export class Sessions {
  constructor(
    private readonly redis: RedisClientType,
    private readonly key: Buffer,
    private readonly limits: { idleMs: number; maxMs: number },
    private readonly now: () => number = Date.now,
  ) {}

  async create(tokens: Tokens): Promise<string> {
    const id = newID();
    const s: Session = { ...tokens, createdAt: this.now() };
    await this.redis.set(sessionKey(id), this.seal(sessionKey(id), s), { expiration: { type: "PX", value: this.limits.idleMs } });
    return id;
  }

  /** Ends a session and answers what it held, so that the provider can be told. */
  async end(id: string): Promise<Session | undefined> {
    const k = sessionKey(id);
    return this.open<Session>(k, await this.redis.getDel(k));
  }

  /** The access token of a live session, renewed when it is about to end. */
  async accessToken(id: string, renew: Renew): Promise<string> {
    const k = sessionKey(id);
    const [raw, left] = await Promise.all([this.redis.get(k), this.redis.pTTL(k)]);
    const s = this.open<Session>(k, raw);
    if (s === undefined || this.now() >= s.createdAt + this.limits.maxMs) {
      throw signedOut();
    }
    if (this.fresh(s)) {
      const ttl = this.ttl(s);
      if (ttl - left > Math.min(60_000, this.limits.idleMs / 10)) {
        await this.redis.pExpire(k, ttl); // not at every request
      }
      return s.access;
    }
    return this.renew(k, s, renew);
  }

  private fresh(s: Session): boolean {
    return s.expiresAt - EARLY_MS > this.now();
  }

  private ttl(s: Session): number {
    return Math.max(1, Math.min(this.limits.idleMs, s.createdAt + this.limits.maxMs - this.now()));
  }

  /**
   * One request renews and the others wait for it: a provider that rotates refresh tokens takes the
   * second use of one for theft, and ends the sign-in.
   */
  private async renew(k: string, stale: Session, renew: Renew): Promise<string> {
    if (stale.refresh === null) {
      await this.redis.del(k);
      throw signedOut();
    }
    const lock = `${k}:renewing`;
    const mine = newID();
    const deadline = Date.now() + LOCK_MS;
    while ((await this.redis.set(lock, mine, { condition: "NX", expiration: { type: "PX", value: LOCK_MS } })) === null) {
      if (Date.now() > deadline) {
        throw new Problem(503, "retry", "your sign-in is being renewed: try again");
      }
      await sleep(50);
    }
    try {
      const s = this.open<Session>(k, await this.redis.get(k));
      if (s === undefined) {
        throw signedOut();
      }
      if (this.fresh(s)) {
        return s.access; // whoever held the lock before did it
      }
      const tokens = s.refresh === null ? undefined : await renew(s.refresh);
      if (tokens === undefined) {
        await this.redis.del(k);
        throw signedOut();
      }
      const next: Session = { ...tokens, refresh: tokens.refresh ?? s.refresh, id: tokens.id ?? s.id, createdAt: s.createdAt };
      // XX: somebody who signed out meanwhile stays signed out.
      const kept = await this.redis.set(k, this.seal(k, next), { condition: "XX", expiration: { type: "PX", value: this.ttl(next) } });
      if (kept === null) {
        throw signedOut();
      }
      return next.access;
    } finally {
      await this.redis.eval(`if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end return 0`, { keys: [lock], arguments: [mine] });
    }
  }

  async begin(state: string, a: Attempt): Promise<void> {
    const k = attemptKey(state);
    await this.redis.set(k, this.seal(k, a), { expiration: { type: "PX", value: ATTEMPT_TTL_MS } });
  }

  /** Takes an attempt: a state answers once. */
  async finish(state: string): Promise<Attempt | undefined> {
    const k = attemptKey(state);
    return this.open<Attempt>(k, await this.redis.getDel(k));
  }

  /** The Redis key is authenticated with the value, so one entry cannot be passed off as another. */
  private seal(name: string, value: object): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv).setAAD(Buffer.from(name));
    const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
  }

  /** Undefined for nothing there, and for anything not sealed under this key (it was changed, or tampered with). */
  private open<T>(name: string, text: string | null): T | undefined {
    if (text === null) {
      return undefined;
    }
    try {
      const b = Buffer.from(text, "base64");
      const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(name)).setAuthTag(b.subarray(12, 28));
      return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8")) as T;
    } catch {
      return undefined;
    }
  }
}

export const signedOut = (): Problem => new Problem(401, "signed_out", "you are signed out: sign in again");
