// The point of it all: what shoppers paid is found again in what the provider and the bank report.
import { expect, test, type APIRequestContext } from "@playwright/test";
import { address, minor, pay, take } from "./shop";

const EDGE = process.env.CONSOLE_URL ?? "http://localhost:3000";
const IDP = process.env.IDP_URL ?? "http://localhost:8081";
const SANDBOX = process.env.SANDBOX_URL ?? "http://localhost:8082";

interface Run {
  status: string;
  input_snapshots: number;
  counts: Record<string, number>;
}

/** Asks the API as the shop's admin. */
async function admin(request: APIRequestContext) {
  const signIn = await request.post(`${IDP}/realms/commerceos/protocol/openid-connect/token`, {
    form: { grant_type: "password", client_id: "demo-seed", scope: "openid email", username: "amina", password: process.env.DEMO_PASSWORD ?? "" },
  });
  expect(signIn.ok()).toBe(true);
  const headers = { authorization: `Bearer ${((await signIn.json()) as { access_token: string }).access_token}` };
  return {
    get: async <T>(path: string): Promise<T> => {
      const res = await request.get(`${EDGE}/api${path}`, { headers });
      expect(res.ok(), `${path}: ${String(res.status())}`).toBe(true);
      return (await res.json()) as T;
    },
    importFile: async (account: string, profile: number, name: string, body: string) => {
      const res = await request.post(`${EDGE}/api/v1/imports`, {
        headers,
        multipart: { account_id: account, profile_id: `00000000-0000-7000-8000-0000000c000${String(profile)}`, file: { name, mimeType: "text/csv", buffer: Buffer.from(body) } },
      });
      expect(res.ok(), `${name}: ${await res.text()}`).toBe(true);
    },
  };
}

test("an order, its payment, the payout and the bank's deposit agree", async ({ page, request }) => {
  await take(page, "/products/gamcha?v=GAMCHA-RED");
  await page.goto("/checkout");
  await address(page);
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await pay(page, "The payment goes through");
  await expect(page.getByRole("heading", { name: "Thank you. Your order is in." })).toBeVisible();
  const paid = minor(await page.locator(".totals dd").last().textContent());
  expect(paid).toBe(43_000);

  // The provider settles, and reports. Nothing here knows the order: only its own payment.
  expect((await request.post(`${SANDBOX}/sandbox/payouts`)).status()).toBe(201);
  const file = async (name: string) => (await request.get(`${SANDBOX}/sandbox/${name}`)).text();
  const [transactions, payouts, statement] = await Promise.all([file("transactions.csv"), file("payouts.csv"), file("bank-statement.csv")]);
  const rows = transactions.trim().split("\n").slice(1);
  const captures = rows.filter((row) => row.includes(",capture,"));
  expect(captures.at(-1)).toContain(",capture,430.00,-12.47,417.53,");

  const as = await admin(request);
  const { merchants } = await as.get<{ merchants: { id: string; shop_handle: string | null }[] }>("/v1/merchants");
  const merchant = merchants.find((m) => m.shop_handle === "taant-ghar")?.id ?? "";
  const { accounts } = await as.get<{ accounts: { id: string; account_kind: string }[] }>(`/v1/merchants/${merchant}/accounts`);
  const account = (kind: string) => accounts.find((a) => a.account_kind === kind)?.id ?? "";
  await as.importFile(account("psp"), 2, "transactions.csv", transactions);
  await as.importFile(account("psp"), 3, "payouts.csv", payouts);
  await as.importFile(account("bank"), 4, "bank-statement.csv", statement);

  const { scopes } = await as.get<{ scopes: { id: string; name: string }[] }>(`/v1/scopes?merchant_id=${merchant}`);
  const scope = scopes.find((s) => s.name === "Online shop")?.id ?? "";
  // Each capture with its order and each refund with its capture, each payout with its deposit and its captures: nothing is left over.
  await expect
    .poll(
      async () => {
        const { runs } = await as.get<{ runs: Run[] }>(`/v1/scopes/${scope}/runs?limit=20`);
        const last = runs[0];
        return last?.status === "completed" ? { ...last.counts, enough: (last.counts.Matched ?? 0) >= rows.length + captures.length } : last?.status;
      },
      { timeout: 45_000, intervals: [1_000] },
    )
    .toMatchObject({ Unmatched: 0, Variance: 0, Duplicate: 0, enough: true });
  // A run between two imports may have found something missing. The exceptions service hears of each run
  // a little later, and closes what the last one no longer finds.
  await expect
    .poll(async () => (await as.get<{ exceptions: unknown[] }>(`/v1/exceptions?merchant_id=${merchant}`)).exceptions, { timeout: 30_000, intervals: [1_000] })
    .toEqual([]);
});
