import type { Pool } from "@commerceos/runtime";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { describe, expect, it } from "vitest";
import { Authenticator } from "../../src/authn.js";

const oidc = { issuer: "https://id.example.test/", audience: "commerceos", jwksURL: "https://id.example.test/jwks", invitationEmail: "required" as const };
const cfg = { oidc, apiKeyPepper: Buffer.alloc(32) };
const noDB = {} as Pool; // oidcIdentity never touches the database

async function signed() {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256" };
  const token = await new SignJWT({ email: "A@Example.test", email_verified: true })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer(oidc.issuer)
    .setAudience(oidc.audience)
    .setSubject("sub-1")
    .setExpirationTime("5m")
    .sign(privateKey);
  return { token, jwks: createLocalJWKSet({ keys: [jwk] }) };
}

const status = (p: Promise<unknown>) => p.then(() => 0, (e: { status?: number; code?: string }) => [e.status, e.code]);

describe("oidcIdentity", () => {
  it("verifies a token and folds only ASCII in its e-mail", async () => {
    const { token, jwks } = await signed();
    const who = await new Authenticator(noDB, cfg, jwks).oidcIdentity(token);
    expect(who).toEqual({ issuer: oidc.issuer, subject: "sub-1", email: "a@example.test", emailVerified: true });
  });

  it("answers 503 when the provider's keys cannot be fetched, however the fetch fails", async () => {
    const { token } = await signed();
    for (const failure of [new TypeError("fetch failed"), Object.assign(new Error("timed out"), { name: "TimeoutError" })]) {
      const down: JWTVerifyGetKey = async () => {
        throw failure;
      };
      expect(await status(new Authenticator(noDB, cfg, down).oidcIdentity(token))).toEqual([503, "identity_provider_unavailable"]);
    }
  });

  it("answers 401 for a key the provider does not have, or a bad signature", async () => {
    const { token } = await signed();
    const other = await signed();
    expect(await status(new Authenticator(noDB, cfg, other.jwks).oidcIdentity(token))).toEqual([401, "unauthenticated"]);
    const forged = `${token.slice(0, token.lastIndexOf("."))}.${other.token.slice(other.token.lastIndexOf(".") + 1)}`;
    expect(await status(new Authenticator(noDB, cfg, (await signed()).jwks).oidcIdentity(forged))).toEqual([401, "unauthenticated"]);
  });
});
