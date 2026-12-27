// Orders and tickets, from what a shopper bought: an agent helps, somebody else approves the money, an
// order manager cancels. The shop, its payment sandbox and every service behind them are the real ones.
import { expect, test, type Browser, type Page } from "@playwright/test";
import { accessible, at, logged } from "./people";

const SHOP = process.env.SHOP_URL ?? "http://localhost:3001";

/** Buys one in the shop, as a guest, and gives the order's number. */
async function buy(browser: Browser, product: string, email: string): Promise<string> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${SHOP}/products/${product}`);
  await page.getByRole("button", { name: /^Add to bag/ }).click();
  await expect(page.getByRole("status")).toContainText("In your bag.");
  await page.goto(`${SHOP}/checkout`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Full name").fill("Nadia Rahman");
  await page.getByLabel("Street and house number").fill("12 Lake Road");
  await page.getByLabel("City or town").fill("Dhaka");
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await page.frameLocator('iframe[title="Secure payment form"]').getByLabel("The payment goes through").check();
  await page.getByRole("button", { name: /^Pay / }).click();
  await expect(page.getByRole("heading", { name: "Thank you. Your order is in." })).toBeVisible();
  const number = (await page.locator(".totals .total dd").textContent()) ?? "";
  await page.context().close();
  return number.trim();
}

/** An admin starts at the first merchant; the shop is the other. */
async function openShop(page: Page): Promise<void> {
  await page.getByLabel("Merchant").selectOption({ label: "Taant Ghar" });
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByLabel("Merchant").locator("option:checked")).toHaveText("Taant Ghar");
}

test("a ticket, its order, and a refund that a second person approves", async ({ browser }) => {
  test.setTimeout(150_000);
  const email = `nadia.${Date.now().toString(36)}@example.com`;
  const number = await buy(browser, "khadi-stole?v=KHADI-STOLE-CLAY", email); // 1,150.00 and 80.00 for delivery

  // The agent lands on the queue, and opens a ticket for somebody on the phone.
  const salma = await at(browser, "salma");
  await expect(salma.getByRole("heading", { name: "Tickets", level: 1 })).toBeVisible();
  await expect(salma.getByRole("link", { name: "My parcel should be here by now" })).toBeVisible();
  await expect(salma.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Exceptions" })).toHaveCount(0);
  await accessible(salma);
  await salma.getByRole("button", { name: "New ticket…" }).click();
  await accessible(salma);
  await salma.getByLabel("Their email address").fill(email);
  await salma.getByLabel("Subject").fill("The stole has a hole");
  await salma.getByLabel("What they asked").fill("It came with a hole near the edge.");
  await salma.getByRole("button", { name: "Open the ticket" }).click();
  await expect(salma.getByRole("heading", { name: "The stole has a hole" })).toBeVisible();
  await salma.getByRole("button", { name: "Take it" }).click();
  await expect(salma.getByRole("button", { name: "Take it" })).toHaveCount(0);

  // What orders says about the order, right now.
  await salma.getByLabel("Link an order").fill(number);
  await salma.getByRole("button", { name: "Link", exact: true }).click();
  const orders = salma.getByRole("region", { name: "Orders" });
  await expect(orders).toContainText("1 × Khadi stole");
  await expect(orders).toContainText("1,230.00");
  await accessible(salma);

  // Above the shop's threshold somebody else has to agree.
  await orders.getByRole("button", { name: "Refund…" }).click();
  const dialog = salma.getByRole("dialog");
  await dialog.getByLabel(/^Amount/).fill("1150");
  await dialog.getByLabel("Reason").selectOption("arrived_damaged");
  await accessible(salma);
  await dialog.getByRole("button", { name: "Ask for the refund" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(orders.getByText("Waiting for approval").first()).toBeVisible({ timeout: 30_000 });

  await salma.getByLabel("Macro").selectOption({ label: "How to return something" });
  await salma.getByRole("button", { name: "Use it" }).click();
  await expect(salma.getByLabel("Your reply")).toHaveValue(new RegExp(number));
  await salma.getByLabel("Your reply").fill("Sorry about that! Your money is on its way.");
  await salma.getByLabel("And then").selectOption("solved");
  await salma.getByRole("button", { name: "Send the reply" }).click();
  await expect(salma.getByLabel("Your reply")).toHaveValue("");
  await expect(salma.locator(".thread")).toContainText("Recorded, not sent", { timeout: 30_000 });

  const amina = await at(browser, "amina");
  await openShop(amina);
  await amina.getByRole("link", { name: "Orders", exact: true }).click();
  await amina.getByRole("link", { name: "Refunds to approve" }).click();
  await accessible(amina);
  const waiting = amina.getByRole("listitem").filter({ hasText: number });
  await expect(waiting).toContainText("1,150.00");
  await waiting.getByRole("button", { name: /^Approve/ }).click();
  await expect(waiting).toHaveCount(0);

  // The agent's page follows, and the order says the same.
  await expect(orders.getByText("Done")).toBeVisible({ timeout: 45_000 });
  await orders.getByRole("link", { name: number }).click();
  await expect(salma.getByRole("heading", { name: `Order ${number}` })).toBeVisible();
  await expect(salma.getByRole("region", { name: "Refunds" })).toContainText("Refunded", { timeout: 45_000 });
  await expect(salma.getByRole("region", { name: "Tickets about it" })).toContainText("The stole has a hole");
  await salma.getByText("Everything that happened").click();
  await accessible(salma);
  await salma.getByRole("button", { name: "Show" }).click();
  await expect(salma.getByText(email)).toBeVisible();

  // An address is found, and stays out of the browser's own.
  await salma.getByRole("link", { name: "Tickets", exact: true }).click();
  await salma.getByLabel("Ticket, order or email address").fill(email);
  await salma.getByRole("button", { name: "Find" }).click();
  await expect(salma.locator("tbody tr")).toHaveCount(1);
  expect(salma.url()).not.toContain("nadia");

  // Who asked, who agreed, who looked at the name, and the money that then moved.
  await amina.goto("/settings/audit");
  await logged(amina, "Salma", "support.ticket.action_requested");
  await logged(amina, "Salma", "orders.refund.requested");
  await logged(amina, "Amina", "orders.refund.approved");
  await logged(amina, "Salma", "orders.order.contact_viewed");
  await logged(amina, "Orders service", "payments.refund.requested");
  await logged(amina, "Amina", "dispatcher.message_template.defaults_installed");
});

test("an order manager finds an order and cancels it; it fits a small, dark screen", async ({ browser }) => {
  test.setTimeout(120_000);
  const number = await buy(browser, "gamcha?v=GAMCHA-INDIGO", "karim@example.com");
  const imran = await at(browser, "imran", "/", { colorScheme: "dark", viewport: { width: 320, height: 700 } });
  const fits = async () => {
    expect(await imran.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await accessible(imran);
  };
  await expect(imran.getByRole("heading", { name: "Orders", level: 1 })).toBeVisible();
  await imran.getByLabel("Order number").fill(number.toLowerCase());
  await imran.getByRole("button", { name: "Find" }).click();
  await expect(imran.locator("tbody tr")).toHaveCount(1);
  await fits();
  await imran.getByRole("link", { name: number }).click();
  await expect(imran.getByRole("heading", { name: `Order ${number}` })).toBeVisible();
  await fits();
  await imran.getByRole("button", { name: "Cancel order…" }).click();
  await fits();
  await imran.getByRole("dialog").getByRole("button", { name: "Cancel the order" }).click();
  await expect(imran.locator(".page-head")).toContainText("Cancelled", { timeout: 45_000 });
  await expect(imran.getByRole("region", { name: "Refunds" })).toContainText("Refunded", { timeout: 45_000 });
  await expect(imran.getByRole("button", { name: "Cancel order…" })).toHaveCount(0);
  await fits();
});

test("a lead's page, and a ticket on a small screen", async ({ browser }) => {
  const amina = await at(browser, "amina", "/", { viewport: { width: 320, height: 700 } });
  const fits = async () => {
    expect(await amina.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await accessible(amina);
  };
  await openShop(amina);
  await amina.getByRole("link", { name: "Tickets", exact: true }).click();
  await amina.getByRole("link", { name: "Can you deliver to Sylhet?" }).click();
  await expect(amina.getByRole("heading", { name: "Can you deliver to Sylhet?" })).toBeVisible();
  await expect(amina.getByLabel("Macro")).toBeVisible();
  await fits();
  await amina.goBack();
  await amina.getByRole("link", { name: "Macros and teams" }).click();
  await expect(amina.getByRole("heading", { name: "Washing a jamdani" })).toBeVisible();
  await fits();
  await amina.getByRole("button", { name: /^Edit… Washing/ }).click();
  await amina.getByLabel("Text").fill("Wash it by hand in cold water.");
  await fits();
  await amina.getByRole("button", { name: "Save" }).click();
  await expect(amina.getByText("Wash it by hand in cold water.")).toBeVisible();
});
