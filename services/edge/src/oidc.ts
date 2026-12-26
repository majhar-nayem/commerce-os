// Sign-in at the identity provider: the authorization code flow with PKCE, as a confidential client.
// The protocol is openid-client's; this module decides what is asked and what a failure means.
import * as oidc from "openid-client";
import type { Config } from "./config.js";
import { Problem } from "./problem.js";
import type { Attempt, Tokens } from "./sessions.js";

const TIMEOUT_S = 10;

export class SignIn {
  private found: Promise<oidc.Configuration> | undefined;

  constructor(
    private readonly cfg: Config["oidc"],
    private readonly origin: string,
    private readonly now: () => number = Date.now,
  ) {}

  get redirectURI(): string {
    return `${this.origin}/auth/callback`;
  }

  /** Where to send the browser, and what to remember until it is back. */
  async start(): Promise<{ url: string; state: string; verifier: string; nonce: string }> {
    const c = await this.provider();
    const [state, nonce, verifier] = [oidc.randomState(), oidc.randomNonce(), oidc.randomPKCECodeVerifier()];
    const url = oidc.buildAuthorizationUrl(c, {
      redirect_uri: this.redirectURI,
      scope: this.cfg.scopes,
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
    });
    return { url: url.href, state, verifier, nonce };
  }

  /** Exchanges the code; the ID token's signature, issuer, audience, expiry and nonce are checked. */
  async complete(query: string, state: string, a: Attempt): Promise<Tokens> {
    const res = await oidc.authorizationCodeGrant(await this.provider(), new URL(`${this.redirectURI}?${query}`), {
      expectedState: state,
      expectedNonce: a.nonce,
      pkceCodeVerifier: a.verifier,
      idTokenExpected: true,
    });
    return this.tokens(res);
  }

  /** Renews the tokens; undefined when the provider refuses: signed out there, or disabled. */
  async renew(refreshToken: string): Promise<Tokens | undefined> {
    const c = await this.provider();
    try {
      return this.tokens(await oidc.refreshTokenGrant(c, refreshToken));
    } catch (err) {
      if (err instanceof oidc.ResponseBodyError && err.error === "invalid_grant") {
        return undefined;
      }
      throw unavailable(err);
    }
  }

  /** The provider's own sign-out page, when it has one: without it the next sign-in asks nothing. */
  async signOutURL(idToken: string | null): Promise<string | null> {
    try {
      const c = await this.provider();
      if (c.serverMetadata().end_session_endpoint === undefined) {
        return null;
      }
      return oidc.buildEndSessionUrl(c, { post_logout_redirect_uri: `${this.origin}/`, ...(idToken === null ? {} : { id_token_hint: idToken }) }).href;
    } catch {
      return null; // the session here has ended either way
    }
  }

  private tokens(r: oidc.TokenEndpointResponse): Tokens {
    // A provider that does not say how long the token lasts gets a short guess, not an endless one.
    const seconds = r.expires_in ?? 60;
    return { access: r.access_token, refresh: r.refresh_token ?? null, id: r.id_token ?? null, expiresAt: this.now() + seconds * 1000 };
  }

  /** Reads the provider's metadata on first use; a failure is not remembered. */
  private provider(): Promise<oidc.Configuration> {
    this.found ??= this.discover().catch((err: unknown) => {
      this.found = undefined;
      throw unavailable(err);
    });
    return this.found;
  }

  private async discover(): Promise<oidc.Configuration> {
    const res = await fetch(this.cfg.discoveryURL, { signal: AbortSignal.timeout(TIMEOUT_S * 1000), redirect: "error" });
    if (!res.ok) {
      throw new Error(`the provider's metadata answered ${res.status}`);
    }
    const meta = (await res.json()) as oidc.ServerMetadata;
    // The metadata may be read from an address inside the network, but it must be this issuer's.
    if (meta.issuer !== this.cfg.issuer) {
      throw new Error("the provider's metadata names another issuer");
    }
    const c = new oidc.Configuration(meta, this.cfg.clientID, undefined, oidc.ClientSecretBasic(this.cfg.clientSecret));
    c.timeout = TIMEOUT_S;
    oidc.enableNonRepudiationChecks(c);
    if (this.cfg.discoveryURL.startsWith("http:")) {
      oidc.allowInsecureRequests(c); // back-channel calls inside the network, as configured
    }
    return c;
  }
}

const unavailable = (cause: unknown): Problem =>
  cause instanceof Problem ? cause : new Problem(503, "identity_provider_unavailable", "sign-in is unavailable: the identity provider did not answer", { cause });
