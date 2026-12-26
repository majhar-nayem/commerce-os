// Fills the demo through the public API, as its people would: a tenant and its admin, a merchant with
// three accounts, a reconciler and an approver, a rule set, and two weeks of files with a few things
// wrong in them. Everything is synthetic. Running it again changes nothing.
const EDGE = "http://edge:8080/api";
const PLATFORM = "http://platform:8080";
const IDP = "http://keycloak:8080/realms/commerceos/protocol/openid-connect/token";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Repeats until it answers something, as the services start and copy facts to each other in their own time. */
async function until(what, fn, seconds = 120) {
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

async function send(url, { method = "GET", token, body, headers = {}, ok = [] } = {}) {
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

async function token(username) {
  const res = await fetch(IDP, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "password", client_id: "demo-seed", scope: "openid email", username, password: process.env.DEMO_PASSWORD }),
  });
  if (!res.ok) throw new Error(`signing ${username} in: ${res.status}`);
  return (await res.json()).access_token;
}

// ------------------------------------------------------------------------------------------ people

const amina = await until("the identity provider", () => token("amina"));
const api = (path, o = {}) => send(EDGE + path, { token: amina, ...o });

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
const me = (await api("/v1/me")).body;
console.log(`tenant ${me.tenant.slug}, admin ${me.principal.display_name}`);

// No rule may accept a difference until an admin says how much is acceptable: 10.00 here.
const settings = (await api("/v1/tenant")).body;
if (settings.tolerance_ceiling_abs_minor === "0") {
  await api("/v1/tenant", { method: "PATCH", body: { version: settings.version, tolerance_ceiling_abs_minor: "1000" } });
}

const merchants = (await api("/v1/merchants")).body.merchants;
const merchant =
  merchants.find((m) => m.name === "Demo Shop") ??
  (await api("/v1/merchants", { method: "POST", body: { name: "Demo Shop", timezone: "Asia/Dhaka", reporting_currency: "BDT", approval_threshold_minor: "100000" } })).body;

const accounts = (await api(`/v1/merchants/${merchant.id}/accounts`)).body.accounts;
const account = async (kind, external, name) =>
  accounts.find((a) => a.external_account_id === external) ??
  (await api(`/v1/merchants/${merchant.id}/accounts`, {
    method: "POST",
    body: { provider: "generic", account_kind: kind, external_account_id: external, display_name: name, currency: "BDT", settlement_tz: "Asia/Dhaka" },
  })).body;
const shop = await account("order_source", "demo-shop", "Web shop orders");
const psp = await account("psp", "demo-psp", "Generic PSP");
const bank = await account("bank", "demo-bank", "City Bank current account");

const users = (await api("/v1/users")).body.users;
for (const [name, display, role] of [["rahim", "Rahim Demo", "reconciler"], ["farida", "Farida Demo", "approver"]]) {
  let user = users.find((u) => u.email === `${name}@demo.test`);
  if (!user) {
    user = (await api("/v1/users", { method: "POST", body: { email: `${name}@demo.test`, display_name: display } })).body.user;
  }
  if (user.status === "invited") {
    // A new link each time: one from an interrupted run was shown once, and is gone.
    const { invitation } = (await api(`/v1/users/${user.id}/invitation`, { method: "POST", body: {} })).body;
    await send(`${EDGE}/v1/invitations/accept`, { method: "POST", token: await token(name), body: { token: invitation.token } });
  }
  await api("/v1/role-bindings", { method: "POST", ok: [409], body: { principal_type: "user", principal_id: user.id, role, merchant_id: merchant.id } });
}
console.log(`merchant ${merchant.name}, three accounts, a reconciler and an approver`);

// ------------------------------------------------------------------------------------------- files

/** The same numbers every time (mulberry32), so that two installations tell the same story. */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function files() {
  const next = random(20261226);
  const today = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const DAYS = 14;
  const date = (ms) => new Date(ms).toISOString().slice(0, 10);
  const taka = (minor) => `${minor < 0 ? "-" : ""}${Math.floor(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, "0")}`;
  const orders = ["order_id,ordered_at,total,status,payment_reference,customer_reference,currency"];
  const txns = ["id,created_at,type,amount,fee,net,settlement_date,payout_id,order_reference,payment_reference,description,currency"];
  const payouts = ["id,created_at,amount,status,arrival_date,transaction_count,currency"];
  const statement = ["date,amount,value_date,description,counterparty,reference,currency"];
  let n = 1000;
  for (let d = 0; d < DAYS; d++) {
    const day = today - (DAYS + 6 - d) * 86_400_000;
    const payout = `po_${501 + d}`;
    let total = 0;
    let count = 0;
    for (let i = 0; i < 20; i++) {
      n++;
      const amount = 20_000 + Math.floor(next() * 480_000);
      const at = day + (8 * 3600 + Math.floor(next() * 40_000)) * 1000;
      let captured = amount;
      if (n === 1037) captured = amount - 50; // half a taka short: inside the rule's tolerance
      if (n === 1093) captured = amount - 15_000; // 150.00 short: outside it
      orders.push(`ORD-${n},${new Date(at).toISOString()},${taka(amount)},paid,,,BDT`);
      if (n === 1064) continue; // ordered, never captured
      const fee = Math.round(captured * 0.029);
      const row = (id, ref) => txns.push(`${id},${new Date(at + 60_000).toISOString()},capture,${taka(captured)},${taka(-fee)},${taka(captured - fee)},${date(day + 86_400_000)},${payout},${ref},,,BDT`);
      row(`ch_${n}`, `ORD-${n}`);
      total += captured - fee;
      count++;
      if (n === 1151) {
        row(`ch_${n}_b`, "ORD-9999"); // captured for an order the shop does not know
        total += captured - fee;
        count++;
      }
    }
    if (d === 8) total -= 25_000; // the provider paid out 250.00 less than its own transactions say
    payouts.push(`${payout},${new Date(day + 2 * 86_400_000).toISOString()},${taka(total)},paid,${date(day + 3 * 86_400_000)},${count},BDT`);
    if (d !== 5) statement.push(`${date(day + 3 * 86_400_000)},${taka(total)},${date(day + 3 * 86_400_000)},SETTLEMENT ${payout.toUpperCase()},Generic PSP Ltd,,BDT`); // one never arrived
  }
  statement.push(`${date(today - 4 * 86_400_000)},500.00,${date(today - 4 * 86_400_000)},TRANSFER IN,Unknown,,BDT`);
  return { orders, txns, payouts, statement };
}

// ---------------------------------------------------------------------------------- reconciliation

const RULES = {
  format: 1,
  rules: [
    {
      key: "capture_to_order", priority: 10, kind: "one_to_one",
      left: { record: "provider_transaction", txn_kinds: ["capture"] }, right: { record: "order" },
      block: { left: "order_reference", right: "external_id" },
      amount: { left: "amount", right: "amount", abs_minor: 100, bps: 0 },
      date_window_days: 3, confidence: "auto",
    },
  ],
  payouts: { enabled: true, bank_window_days: 5 },
};

// recon and ingestion learn of the merchant from platform's events: ask until they have.
const scopes = await until("recon to know the merchant", async () => (await api(`/v1/scopes?merchant_id=${merchant.id}`)).body.scopes);
// Each step looks at what is there first, so a seed that was interrupted goes on where it stopped.
const scope =
  scopes.find((s) => s.name === "Web shop") ??
  (await until("recon to know the accounts", async () => (await api("/v1/scopes", { method: "POST", body: { merchant_id: merchant.id, name: "Web shop", account_ids: [shop.id, psp.id, bank.id] } })).body));
if (scope.active_rule_set_version_id === null) {
  // The files first: nothing runs without rules, so turning them on gives one run over every file.
  const f = files();
  for (const [acct, profile, rows, name] of [[shop, 1, f.orders, "orders"], [psp, 2, f.txns, "transactions"], [psp, 3, f.payouts, "payouts"], [bank, 4, f.statement, "bank-statement"]]) {
    await until(`ingestion to take ${name}.csv`, async () => {
      const form = new FormData();
      form.set("account_id", acct.id);
      form.set("profile_id", `00000000-0000-7000-8000-0000000c000${profile}`);
      form.set("file", new Blob([rows.join("\n") + "\n"], { type: "text/csv" }), `${name}.csv`);
      const r = (await api("/v1/imports", { method: "POST", body: form })).body;
      console.log(`${name}.csv: ${r.import.status}`);
      return true;
    });
  }
  const draft = await until("recon to take the rules", async () => (await api(`/v1/scopes/${scope.id}/rule-sets`, { method: "POST", body: { name: "Orders captures and payouts", definition: RULES } })).body, 30);
  await api(`/v1/rule-set-versions/${draft.id}/activate`, { method: "POST", body: {} });
}

const run = await until("a run over every file", async () => {
  const { runs } = (await api(`/v1/scopes/${scope.id}/runs?limit=100`)).body;
  // After a hundred others the first one is out of sight, and long since looked at.
  return runs.find((r) => r.status === "completed" && r.input_snapshots === 4) ?? (runs.length === 100 && null);
}, 180);
if (run === null) {
  console.log("filled before");
  process.exit(0);
}
console.log("reconciled:", JSON.stringify(run.counts));
// The files hold eight planted problems and two differences the rule allows; anything else is a fault.
const { Items, Matched, Variance, Unmatched } = run.counts;
if (Items !== 588 || Matched !== 578 || Variance !== 2 || Unmatched !== 8) throw new Error("that is not what these files should give");
const open = await until("its exceptions", async () => {
  const list = (await api(`/v1/exceptions?merchant_id=${merchant.id}&limit=200`)).body.exceptions;
  return list.length > 0 && list;
}, 60);
console.log(`${open.length} exceptions to look at`);
