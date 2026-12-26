// What every part of the seed does as somebody: wait for the services, sign in, ask the public API.
export const EDGE = "http://edge:8080/api";
const PLATFORM = "http://platform:8080";
const IDP = "http://keycloak:8080/realms/commerceos/protocol/openid-connect/token";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Repeats until it answers something, as the services start and copy facts to each other in their own time. */
export async function until(what, fn, seconds = 120) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v !== undefined && v !== false) return v;
    } catch (err) {
      last = err;
    }
    await sleep(500);
  }
  throw new Error(`gave up waiting for ${what}${last ? `: ${last.message}` : ""}`);
}

export async function send(url, { method = "GET", token, body, headers = {}, ok = [] } = {}) {
  const form = body instanceof FormData;
  const res = await fetch(url, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !form ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text === "" ? undefined : JSON.parse(text);
  if (!res.ok && !ok.includes(res.status)) throw new Error(`${method} ${url}: ${res.status} ${text.slice(0, 300)}`);
  return { status: res.status, body: json };
}

export async function token(username) {
  const res = await fetch(IDP, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "password", client_id: "demo-seed", scope: "openid email", username, password: process.env.DEMO_PASSWORD }),
  });
  if (!res.ok) throw new Error(`signing ${username} in: ${res.status}`);
  return (await res.json()).access_token;
}

// ----------------------------------------------------------------------------- the tenant and its admin

const amina = await until("the identity provider", () => token("amina"));
/** Asks the public API as Amina, the admin. */
export const api = (path, o = {}) => send(EDGE + path, { token: amina, ...o });

const signedIn = await until("the edge", () => send(`${EDGE}/v1/me`, { token: amina, ok: [401] }));
if (signedIn.status === 401) {
  const made = await send(`${PLATFORM}/v1/operator/tenants`, {
    method: "POST",
    token: process.env.PLATFORM_BOOTSTRAP_TOKEN,
    body: { slug: "demo", name: "Demo Trading", admin_email: "amina@demo.test", admin_display_name: "Amina Demo" },
  });
  if (!made.body.invitation) throw new Error("the tenant exists, but its admin never accepted: start again with an empty volume");
  await api("/v1/invitations/accept", { method: "POST", body: { token: made.body.invitation.token } });
}
export const me = (await api("/v1/me")).body;
console.log(`tenant ${me.tenant.slug}, admin ${me.principal.display_name}`);

// No rule may accept a difference until an admin says how much is acceptable: 10.00 here.
const settings = (await api("/v1/tenant")).body;
if (settings.tolerance_ceiling_abs_minor === "0") {
  await api("/v1/tenant", { method: "PATCH", body: { version: settings.version, tolerance_ceiling_abs_minor: "1000" } });
}

/** Somebody of the demo, in the tenant and with a role over one merchant. */
export async function person(name, role, merchant_id) {
  let user = (await api("/v1/users")).body.users.find((u) => u.email === `${name}@demo.test`);
  if (!user) {
    user = (await api("/v1/users", { method: "POST", body: { email: `${name}@demo.test`, display_name: `${name[0].toUpperCase()}${name.slice(1)} Demo` } })).body.user;
  }
  if (user.status === "invited") {
    // A new link each time: one from an interrupted run was shown once, and is gone.
    const { invitation } = (await api(`/v1/users/${user.id}/invitation`, { method: "POST", body: {} })).body;
    await send(`${EDGE}/v1/invitations/accept`, { method: "POST", token: await token(name), body: { token: invitation.token } });
  }
  await api("/v1/role-bindings", { method: "POST", ok: [409], body: { principal_type: "user", principal_id: user.id, role, merchant_id } });
  return user.id;
}
