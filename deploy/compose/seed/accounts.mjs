// The first part of the seed: the tenant, the merchant that sells, "Taant Ghar" (the loom house), and
// its accounts, with the secrets that belong to them. payments, fulfilment and the sandbox start when
// the files are there. Each step looks at what is there first, so running it again changes nothing.
import { rename, writeFile } from "node:fs/promises";
import { api, me } from "./api.mjs";

const HANDLE = "taant-ghar";
/** What fulfilment knows the carrier's secrets by. */
export const CARRIER = { credentials_ref: "vault://taant-ghar/carrier/credentials", webhook_secret_ref: "vault://taant-ghar/carrier/webhook" };

/** Found or made, by both parts of the seed. */
export async function shopAccounts() {
  const post = async (path, body) => (await api(path, { method: "POST", body })).body;
  const merchant =
    (await api("/v1/merchants")).body.merchants.find((m) => m.shop_handle === HANDLE) ??
    (await post("/v1/merchants", { name: "Taant Ghar", timezone: "Asia/Dhaka", reporting_currency: "BDT", approval_threshold_minor: "100000", shop_handle: HANDLE, shop_url: "http://localhost:3001" }));
  const of = `/v1/merchants/${merchant.id}/accounts`;
  const had = (await api(of)).body.accounts;
  const account = async (provider, account_kind, external_account_id, display_name) =>
    had.find((a) => a.external_account_id === external_account_id) ?? (await post(of, { provider, account_kind, external_account_id, display_name, currency: "BDT", settlement_tz: "Asia/Dhaka" }));
  return {
    merchant,
    psp: await account("stripe", "psp", "taant-ghar-sandbox", "Payment sandbox"),
    bank: await account("generic", "bank", "taant-ghar-bank", "City Bank, shop account"),
    store: await account("commerceos", "order_source", "taant-ghar-store", "Orders of this shop"),
  };
}

/** Whole or not at all: a service may be reading it. */
export async function give(file, value) {
  await writeFile(`${file}.new`, JSON.stringify(value), { mode: 0o644 });
  await rename(`${file}.new`, file);
}

if (process.argv[1] === import.meta.filename) {
  const { merchant, psp } = await shopAccounts();
  const of = { tenant_id: me.tenant.id, merchant_id: merchant.id };
  await give(`${process.env.ACCOUNTS_DIR}/accounts.json`, [{ ...of, account_id: psp.id, provider: "stripe", secret_key: process.env.SANDBOX_SECRET_KEY, webhook_secret: process.env.SANDBOX_WEBHOOK_SECRET, capture_method: "automatic" }]);
  await give(`${process.env.CARRIERS_DIR}/carriers.json`, [
    { ...of, ref: CARRIER.credentials_ref, value: process.env.CARRIER_CREDENTIALS },
    { ...of, ref: CARRIER.webhook_secret_ref, value: process.env.CARRIER_WEBHOOK_SECRET },
  ]);
  console.log(`accounts of ${merchant.name}, and their secrets for payments and fulfilment`);
}
