// What becomes of an order after it is paid, through every service it passes: packed and handed over by
// fulfilment, told to the shopper, counted by analytics, and explained by ai. The console has no pages
// for parcels and reports yet, so those steps ask the same API with the session of somebody signed in.
import { expect, test, type Page } from "@playwright/test";
import { at, buy, logged, openShop } from "./people";

const MAIL = process.env.MAIL_URL ?? "http://localhost:8025";
const SANDBOX = process.env.SANDBOX_URL ?? "http://localhost:8082";

interface Answer<T> {
  status: number;
  type: string;
  body: T;
}
/** Asks the API as the console would, from its page: a POST with `sent`, or with nothing in it for null. A label or a CSV file comes back as text. */
async function ask<T>(page: Page, path: string, body?: unknown): Promise<Answer<T>> {
  return page.evaluate(
    async ([to, sent]) => {
      const res = await fetch(
        `/api/v1/${to}`,
        sent === undefined
          ? {}
          : { method: "POST", headers: { "idempotency-key": crypto.randomUUID(), ...(sent === null ? {} : { "content-type": "application/json" }) }, body: sent === null ? null : JSON.stringify(sent) },
      );
      const type = res.headers.get("content-type") ?? "";
      return { status: res.status, type, body: type.includes("json") ? await res.json() : await res.text() };
    },
    [path, body] as const,
  ) as Promise<Answer<T>>;
}

interface Parcel {
  id: string;
  status: string;
  tracking_number: string | null;
}
interface Work {
  id: string;
  order_id: string;
  order_number: string;
  method: string;
  status: string;
}
interface Line {
  order_line_no: number;
  quantity: number;
}

/** The subjects of the letters somebody got. */
async function letters(to: string): Promise<string[]> {
  const found = (await (await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`)).json()) as { messages: { Subject: string }[] };
  return found.messages.map((m) => m.Subject);
}

test("an order is packed, shipped, delivered, and counted", async ({ browser }) => {
  test.setTimeout(150_000);
  const email = `parcel.${Date.now().toString(36)}@example.com`;
  const amina = await at(browser, "amina");
  await openShop(amina);
  const shop = await amina.getByLabel("Merchant").inputValue();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date()); // the shop's own day
  const sold = async () => {
    const { status, body } = await ask<{ rows: { orders: number }[] }>(amina, `merchants/${shop}/reports/sales?from=${today}&to=${today}`);
    expect(status).toBe(200);
    return body.rows.reduce((n, r) => n + r.orders, 0);
  };
  const soldBefore = await sold();
  const number = await buy(browser, "khadi-stole?v=KHADI-STOLE-CLAY", email);

  // Fulfilment plans it once orders and inventory have both said yes.
  let work: Work | undefined;
  await expect(async () => {
    const { status, body } = await ask<{ items: Work[] }>(amina, `merchants/${shop}/fulfilment-orders?limit=50`);
    expect(status).toBe(200);
    work = body.items.find((w) => w.order_number === number);
    expect(work).toMatchObject({ method: "ship" });
  }).toPass({ timeout: 45_000 });
  const w = (await ask<Work & { lines: Line[] }>(amina, `fulfilment-orders/${(work as Work).id}`)).body; // the list leaves the lines out

  const carrier = (await ask<{ items: { id: string }[] }>(amina, `merchants/${shop}/carrier-accounts`)).body.items[0];
  const packed = await ask<Parcel>(amina, `fulfilment-orders/${w.id}/shipments`, {
    carrier_account_id: carrier?.id,
    service: "standard",
    weight_g: 320,
    lines: w.lines.map((l) => ({ order_line_no: l.order_line_no, quantity: l.quantity })),
  });
  expect(packed.status).toBe(201);
  const parcel = async () => (await ask<Parcel>(amina, `shipments/${packed.body.id}`)).body;
  await expect.poll(async () => (await parcel()).tracking_number, { timeout: 30_000 }).toMatch(/^SBX/);

  // The label has the address the shopper gave, which nothing else here has kept.
  const label = await ask<string>(amina, `shipments/${packed.body.id}/label`);
  expect(label.status).toBe(200);
  expect(label.body).toContain("SANDBOX LABEL - NOT FOR SHIPPING");
  expect(label.body).toContain("12 Lake Road");

  expect([200, 202]).toContain((await ask(amina, `shipments/${packed.body.id}/ship`, null)).status);
  await expect.poll(async () => (await parcel()).status, { timeout: 30_000 }).toBe("shipped");
  await expect.poll(() => letters(email), { timeout: 45_000 }).toContain(`Order ${number} is on its way`);

  // Orders heard it from fulfilment, and its page says so.
  await amina.goto(`/m/${shop}/orders/${w.order_id}`);
  await expect(amina.getByRole("heading", { name: `Order ${number}` })).toBeVisible();
  await expect(async () => {
    await amina.reload();
    await expect(amina.locator(".page-head")).toContainText("Shipped", { timeout: 3_000 });
  }).toPass({ timeout: 30_000 });

  // The carrier brings it.
  const { tracking_number } = await parcel();
  const told = await fetch(`${SANDBOX}/sandbox/parcels?tracking_number=${tracking_number}&status=DELIVERED`, { method: "POST" });
  expect(told.status).toBe(202);
  await expect.poll(async () => (await parcel()).status, { timeout: 30_000 }).toBe("delivered");
  await expect.poll(() => letters(email), { timeout: 45_000 }).toContain(`Order ${number} delivered`);

  // Analytics counts it on the shop's day, and gives the same as a file.
  await expect.poll(sold, { timeout: 45_000 }).toBeGreaterThan(soldBefore);
  const file = await ask<string>(amina, `merchants/${shop}/reports/sales?from=${today}&to=${today}&format=csv`);
  expect(file.type).toContain("text/csv");
  expect(file.body).toContain("net_minor");
  const nobody = await ask<{ code: string }>(await at(browser, "salma"), `merchants/${shop}/reports/sales?from=${today}&to=${today}`);
  expect(nobody.status).toBe(403); // an agent answers tickets, and is not shown what the shop earns

  await amina.goto("/settings/audit");
  for (const what of ["shipment.packed", "shipment.label_opened", "shipment.ship_requested"]) {
    await logged(amina, "Amina", `fulfilment.${what}`);
  }
});

test("ai explains an exception and sorts a ticket, and says that a model wrote it", async ({ browser }) => {
  test.setTimeout(120_000);
  const rahim = await at(browser, "rahim");
  await rahim.getByRole("row", { name: /ORD-1064/ }).getByRole("link").click();
  const ai = rahim.getByRole("region", { name: "AI investigation" });
  await ai.getByRole("button", { name: "Investigate" }).click();
  await expect(ai).toContainText("Written by fake-rules-1", { timeout: 60_000 });
  await expect(ai).toContainText("The difference is");

  const salma = await at(browser, "salma");
  await salma.getByRole("link", { name: "My parcel should be here by now" }).click();
  await salma.getByRole("button", { name: "Suggest a category" }).click();
  await expect(salma.locator(".ai-answer")).toContainText(/delivery/i, { timeout: 45_000 });
  await expect(salma.locator(".ai-answer")).toContainText("Written by a model");

  const amina = await at(browser, "amina", "/settings/audit");
  await logged(amina, "Rahim", "ai.investigation.requested");
  await logged(amina, "Salma", "ai.assistance.requested");
});
