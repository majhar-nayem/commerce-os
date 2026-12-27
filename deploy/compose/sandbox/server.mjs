// A stand-in for Stripe, for this stack only: the part of its API that payments uses, its signed
// webhooks, and a stripe.js with the calls the storefront makes, so the storefront and payments run
// the code they would run against Stripe. No money, no cards: the shopper chooses how the payment
// ends, and there is no field a card number could be typed into.
//
// It was written from Stripe's documentation and payments' adapter, and has not been compared with
// Stripe itself. It also writes what a provider would report afterwards (/sandbox/*.csv), which is
// what reconciliation compares the orders with.
//
// And it stands in for the carrier's messages: POST /sandbox/parcels?tracking_number=…&status=DELIVERED
// tells fulfilment so, signed as the carrier would.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const PORT = Number(process.env.SANDBOX_PORT ?? 8082);
const STATE = process.env.SANDBOX_STATE_FILE ?? "/state/state.json";
const WEBHOOKS = process.env.SANDBOX_WEBHOOK_URL ?? "http://payments:8081/webhooks";
const CARRIER_WEBHOOKS = "http://fulfilment:8081/webhooks/carriers";
/** payments' own file: the one account here, with its key and webhook secret. */
const [account] = JSON.parse(readFileSync(process.env.SANDBOX_ACCOUNTS_FILE, "utf8"));
const asset = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const STRIPE_JS = asset("stripe.js");
const FRAME = asset("frame.html");
const CHALLENGE = asset("challenge.html");

const db = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { intents: {}, refunds: [], replies: {}, payouts: [] };
function save() {
  writeFileSync(`${STATE}.new`, JSON.stringify(db));
  renameSync(`${STATE}.new`, STATE);
}
const newID = (prefix) => `${prefix}_${randomBytes(12).toString("hex")}`;
const now = () => Math.floor(Date.now() / 1000);

// ------------------------------------------------------------------------------------------ the API

const stripeError = (status, type, code, more = {}) => [status, { error: { type, code, message: `sandbox: ${code}`, ...more } }];
const missing = () => stripeError(404, "invalid_request_error", "resource_missing");
const unexpected = () => stripeError(400, "invalid_request_error", "payment_intent_unexpected_state");

/** `metadata[a]=b` as { a: "b" }. */
const metadata = (form) => Object.fromEntries([...form].flatMap(([k, v]) => (/^metadata\[(.+)\]$/.test(k) ? [[k.slice(9, -1), v]] : [])));
const refundWire = (r) => ({ ...r, object: "refund" });
const wire = (i) => ({
  id: i.id, object: "payment_intent", livemode: false, status: i.status, currency: i.currency, amount: i.amount,
  amount_capturable: i.capturable, amount_received: i.received, client_secret: i.secret, capture_method: i.manual ? "manual" : "automatic",
  metadata: i.metadata, cancellation_reason: i.cancelled ?? null, last_payment_error: i.error ?? null, created: i.created,
});

function api(method, path, form) {
  const [resource, id, action] = path;
  if (resource === "payment_intents" && method === "POST" && id === undefined) {
    const amount = Number(form.get("amount"));
    if (!Number.isSafeInteger(amount) || amount < 1 || !/^[a-z]{3}$/.test(form.get("currency") ?? "")) {
      return stripeError(400, "invalid_request_error", "parameter_invalid_integer");
    }
    const i = {
      id: newID("pi"), status: "requires_payment_method", currency: form.get("currency"), amount, capturable: 0, received: 0,
      manual: form.get("capture_method") === "manual", metadata: metadata(form), created: now(),
    };
    i.secret = `${i.id}_secret_${randomBytes(16).toString("hex")}`;
    db.intents[i.id] = i;
    return [200, wire(i)];
  }
  if (resource === "payment_intents") {
    const i = db.intents[id];
    if (i === undefined) return missing();
    if (method === "GET" && action === undefined) return [200, wire(i)];
    if (method === "POST" && action === "capture") {
      const n = Number(form.get("amount_to_capture") ?? i.capturable);
      if (i.status !== "requires_capture" || n < 1 || n > i.capturable) return unexpected();
      took(i, n);
      i.capturable -= n;
      if (form.get("final_capture") !== "false" || i.capturable === 0) Object.assign(i, { status: "succeeded", capturable: 0 });
      announce("payment_intent.succeeded", wire(i));
      return [200, wire(i)];
    }
    if (method === "POST" && action === "cancel") {
      if (i.status === "succeeded" || i.status === "canceled") return unexpected();
      Object.assign(i, { status: "canceled", capturable: 0, cancelled: "requested_by_customer" });
      announce("payment_intent.canceled", wire(i));
      return [200, wire(i)];
    }
  }
  if (resource === "refunds" && method === "POST" && id === undefined) {
    const i = db.intents[form.get("payment_intent")];
    if (i === undefined) return missing();
    const amount = Number(form.get("amount"));
    const already = db.refunds.filter((r) => r.payment_intent === i.id && r.status !== "failed").reduce((n, r) => n + r.amount, 0);
    if (!Number.isSafeInteger(amount) || amount < 1 || already + amount > i.received) return stripeError(400, "invalid_request_error", "charge_already_refunded");
    const r = { id: newID("re"), status: "succeeded", currency: i.currency, amount, payment_intent: i.id, metadata: metadata(form), created: now() };
    db.refunds.push(r);
    announce("charge.refunded", { id: i.charges?.[0]?.id ?? "ch_none", object: "charge", payment_intent: i.id });
    return [200, refundWire(r)];
  }
  if (resource === "refunds" && method === "GET") {
    if (id === undefined) return [200, { object: "list", has_more: false, data: db.refunds.filter((r) => r.payment_intent === form.get("payment_intent")).map(refundWire) }];
    const r = db.refunds.find((x) => x.id === id);
    return r === undefined ? missing() : [200, refundWire(r)];
  }
  return stripeError(404, "invalid_request_error", "unknown_route");
}

const took = (i, amount) => {
  i.received += amount;
  (i.charges ??= []).push({ id: newID("ch"), amount, at: now() });
};

/** An idempotency key replays its first answer; the same key with another request is refused. */
function idempotent(method, url, key, body, run) {
  if (method !== "POST") return run();
  if (!key) return stripeError(400, "invalid_request_error", "idempotency_key_missing");
  const hash = createHash("sha256").update(`${url}\n${body}`).digest("hex");
  const had = db.replies[key];
  if (had !== undefined) return had.hash === hash ? had.answer : stripeError(400, "idempotency_error", "idempotency_key_in_use");
  const answer = run();
  db.replies[key] = { hash, answer };
  save();
  return answer;
}

// ----------------------------------------------------------------------------------------- webhooks

function announce(type, object) {
  const body = JSON.stringify({ id: newID("evt"), object: "event", type, livemode: false, created: now(), data: { object } });
  void (async () => {
    for (const wait of [200, 2_000, 10_000, 60_000]) {
      await new Promise((r) => setTimeout(r, wait));
      const t = now();
      const v1 = createHmac("sha256", account.webhook_secret).update(`${t}.${body}`).digest("hex");
      try {
        const res = await fetch(`${WEBHOOKS}/${account.account_id}`, {
          method: "POST", body, headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${v1}` }, signal: AbortSignal.timeout(5_000),
        });
        await res.arrayBuffer();
        if (res.ok) return;
        console.log(`webhook ${type}: ${res.status}`);
      } catch (err) {
        console.log(`webhook ${type}: ${err.message}`);
      }
    }
  })();
}

// -------------------------------------------------------------------------------------- the carrier

const PARCEL = new Set(["IN_TRANSIT", "DELIVERED", "EXCEPTION", "RETURNED"]);

async function aboutParcel(query) {
  const [tracking_number, status] = [query.get("tracking_number") ?? "", query.get("status") ?? ""];
  if (!/^SBX[A-Z0-9]{1,40}$/.test(tracking_number) || !PARCEL.has(status)) return [400, { error: `say tracking_number=SBX… and status=${[...PARCEL].join("|")}` }];
  // The seed connects the carrier when fulfilment runs, which is after this has started.
  if (!existsSync(process.env.SANDBOX_CARRIER_FILE)) return [409, { error: "the shop has no carrier yet" }];
  const { account_id } = JSON.parse(readFileSync(process.env.SANDBOX_CARRIER_FILE, "utf8"));
  const body = JSON.stringify({ id: newID("trk"), type: "tracking", tracking_number, status, occurred_at: new Date().toISOString() });
  const t = now();
  const v1 = createHmac("sha256", process.env.SANDBOX_CARRIER_SECRET).update(`${t}.${body}`).digest("hex");
  const res = await fetch(`${CARRIER_WEBHOOKS}/${account_id}`, {
    method: "POST", body, headers: { "content-type": "application/json", "x-carrier-signature": `t=${t},v1=${v1}` }, signal: AbortSignal.timeout(5_000),
  });
  await res.arrayBuffer();
  return res.ok ? [202, { told: "fulfilment", tracking_number, status }] : [502, { error: `fulfilment answered ${res.status}` }];
}

// -------------------------------------------------------------------------------------- the shopper

const bySecret = (secret) => {
  const i = db.intents[String(secret).split("_secret_")[0]];
  const a = Buffer.from(String(secret));
  const b = Buffer.from(i?.secret ?? "");
  return i !== undefined && a.length === b.length && timingSafeEqual(a, b) ? i : undefined;
};

/** Only back to a page on this machine: this is no place to be sent elsewhere from. */
function returnTo(url, i) {
  const u = URL.parse(String(url));
  if (u === null || u.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(u.hostname)) return undefined;
  u.searchParams.set("payment_intent", i.id);
  u.searchParams.set("payment_intent_client_secret", i.secret);
  u.searchParams.set("redirect_status", ["succeeded", "requires_capture"].includes(i.status) ? "succeeded" : "failed");
  return u.href;
}

function paid(i) {
  delete i.error;
  if (i.manual) Object.assign(i, { status: "requires_capture", capturable: i.amount });
  else {
    took(i, i.amount);
    i.status = "succeeded";
  }
  announce(i.manual ? "payment_intent.amount_capturable_updated" : "payment_intent.succeeded", wire(i));
}

function declined(i, code) {
  i.status = "requires_payment_method";
  i.error = { type: "card_error", code: code === "authentication_failed" ? "payment_intent_authentication_failure" : "card_declined", ...(code === "authentication_failed" ? {} : { decline_code: code }) };
  announce("payment_intent.payment_failed", wire(i));
}

function confirm({ client_secret: secret, outcome, return_url: back }) {
  const i = bySecret(secret);
  if (i === undefined || returnTo(back, i) === undefined) return [400, { error: { type: "invalid_request_error", message: "This payment cannot be confirmed here." } }];
  if (i.status === "succeeded" || i.status === "requires_capture") return [200, { redirect: returnTo(back, i) }];
  if (i.status === "canceled") return [400, { error: { type: "invalid_request_error", code: "payment_intent_unexpected_state", message: "This payment was cancelled." } }];
  if (outcome === "declined") {
    declined(i, "generic_decline");
    save();
    return [402, { error: { type: "card_error", code: "card_declined", decline_code: "generic_decline", message: "Your card was declined." } }];
  }
  if (outcome === "challenge") {
    i.status = "requires_action";
    save();
    return [200, { redirect: `/challenge?${new URLSearchParams({ client_secret: i.secret, return_url: back })}` }];
  }
  paid(i);
  save();
  return [200, { redirect: returnTo(back, i) }];
}

/** The bank's own page, as with 3-D Secure: the shopper approves or refuses, and is sent back. */
function answerChallenge(form) {
  const i = bySecret(form.get("client_secret"));
  if (i === undefined || returnTo(form.get("return_url"), i) === undefined) return undefined;
  if (i.status === "requires_action") {
    if (form.get("answer") === "approve") paid(i);
    else declined(i, "authentication_failed");
    save();
  }
  return returnTo(form.get("return_url"), i);
}

// ------------------------------------------------------------------- what the provider reports later

const money = (n) => `${n < 0 ? "-" : ""}${Math.floor(Math.abs(n) / 100)}.${String(Math.abs(n) % 100).padStart(2, "0")}`;
const iso = (s) => new Date(s * 1000).toISOString();
const feeOf = (n) => Math.round(n * 0.029);

/** Every capture and refund, oldest first, with the payment intent payments knows it by. */
function transactions() {
  const all = Object.values(db.intents).flatMap((i) => (i.charges ?? []).map((c) => ({ id: c.id, at: c.at, type: "capture", amount: c.amount, fee: -feeOf(c.amount), i })));
  for (const r of db.refunds.filter((x) => x.status === "succeeded")) all.push({ id: r.id, at: r.created, type: "refund", amount: -r.amount, fee: 0, i: db.intents[r.payment_intent] });
  const payoutOf = new Map(db.payouts.flatMap((p) => p.members.map((m) => [m, p])));
  return all.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)).map((t) => ({ ...t, payout: payoutOf.get(t.id) }));
}

function payOut() {
  const due = transactions().filter((t) => t.payout === undefined);
  const amount = due.reduce((n, t) => n + t.amount + t.fee, 0);
  if (amount <= 0) return undefined;
  const p = { id: newID("po"), at: now(), amount, currency: due[0].i.currency.toUpperCase(), members: due.map((t) => t.id) };
  db.payouts.push(p);
  save();
  return p;
}

const csv = {
  "transactions.csv": () => [
    "id,created_at,type,amount,fee,net,settlement_date,payout_id,order_reference,payment_reference,description,currency",
    ...transactions().map((t) => [
      t.id, iso(t.at), t.type, money(t.amount), money(t.fee), money(t.amount + t.fee), t.payout ? iso(t.payout.at).slice(0, 10) : "", t.payout?.id ?? "", "",
      t.i.metadata.cos_payment_intent_id ?? "", "", t.i.currency.toUpperCase(),
    ].join(",")),
  ],
  "payouts.csv": () => [
    "id,created_at,amount,status,arrival_date,transaction_count,currency",
    ...db.payouts.map((p) => [p.id, iso(p.at), money(p.amount), "paid", iso(p.at).slice(0, 10), p.members.length, p.currency].join(",")),
  ],
  "bank-statement.csv": () => [
    "date,amount,value_date,description,counterparty,reference,currency",
    ...db.payouts.map((p) => [iso(p.at).slice(0, 10), money(p.amount), iso(p.at).slice(0, 10), `SETTLEMENT ${p.id.toUpperCase()}`, "Payment sandbox", "", p.currency].join(",")),
  ],
};

// ------------------------------------------------------------------------------------------- serving

async function bodyOf(req) {
  let out = "";
  for await (const c of req) {
    out += c;
    if (out.length > 65_536) throw new Error("body too large");
  }
  return out;
}

const PAGE = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors http://localhost:* http://127.0.0.1:*; base-uri 'none'" };

createServer(async (req, res) => {
  const send = (status, headers, body) => res.writeHead(status, { "x-content-type-options": "nosniff", ...headers }).end(body);
  const json = (status, body) => send(status, { "content-type": "application/json", "cache-control": "no-store" }, JSON.stringify(body));
  try {
    const url = new URL(req.url, "http://sandbox");
    const path = url.pathname;
    if (path === "/healthz") return send(204, {});
    if (path.startsWith("/v1/")) {
      if (req.headers.authorization !== `Bearer ${account.secret_key}`) return json(...stripeError(401, "invalid_request_error", "api_key_invalid"));
      const body = await bodyOf(req);
      const form = req.method === "GET" ? url.searchParams : new URLSearchParams(body);
      const [status, answer] = idempotent(req.method, path, req.headers["idempotency-key"], body, () => api(req.method, path.slice(4).split("/"), form));
      return json(status, answer);
    }
    if (req.method === "GET" && path === "/v3/stripe.js") return send(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "cross-origin-resource-policy": "cross-origin" }, STRIPE_JS);
    if (req.method === "GET" && path === "/frame") return send(200, PAGE, FRAME);
    if (req.method === "GET" && path === "/challenge") return send(200, PAGE, CHALLENGE);
    if (req.method === "POST" && path === "/confirm") return json(...confirm(JSON.parse(await bodyOf(req))));
    if (req.method === "POST" && path === "/challenge") {
      const back = answerChallenge(new URLSearchParams(await bodyOf(req)));
      return back === undefined ? send(400, { "content-type": "text/plain" }, "This payment cannot be confirmed here.") : send(303, { location: back });
    }
    if (req.method === "POST" && path === "/sandbox/payouts") {
      const p = payOut();
      return p === undefined ? json(409, { error: "nothing to pay out" }) : json(201, { id: p.id, amount: money(p.amount), currency: p.currency, transactions: p.members.length });
    }
    if (req.method === "POST" && path === "/sandbox/parcels") return json(...(await aboutParcel(url.searchParams)));
    const file = csv[path.replace("/sandbox/", "")];
    if (req.method === "GET" && file !== undefined) return send(200, { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" }, `${file().join("\n")}\n`);
    return json(404, { error: "no such page" });
  } catch (err) {
    console.log(err);
    return json(500, { error: { type: "api_error", code: "sandbox_failed" } });
  }
}).listen(PORT, () => console.log(`payment sandbox on ${PORT}`));

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
