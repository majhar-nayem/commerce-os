import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";

const password = process.env.DEMO_PASSWORD ?? "";

export async function signIn(page: Page, who: string): Promise<void> {
  expect(password, "DEMO_PASSWORD, from deploy/compose/.env").not.toBe("");
  await page.getByRole("link", { name: "Sign in" }).click();
  await page.getByLabel("Username or email").fill(who);
  await page.locator("input[type=password]").fill(password);
  await page.getByRole("button", { name: "Sign In" }).click();
}

/** Somebody of the staff at a page of the console, in a browser of their own. */
export async function at(browser: Browser, who: string, path = "/", options: BrowserContextOptions = {}): Promise<Page> {
  const page = await (await browser.newContext(options)).newPage();
  await page.goto(path);
  await signIn(page, who);
  return page;
}

/** The audit log, already open, has what somebody did; it is told a moment after the act. */
export async function logged(admin: Page, who: string, what: string): Promise<void> {
  await admin.getByLabel("Part").selectOption(what.split(".")[0] as string);
  const row = admin.getByRole("row", { name: what }).filter({ hasText: who }).first();
  await expect(async () => {
    if (!(await row.isVisible())) {
      await admin.reload();
    }
    await expect(row).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 30_000 });
}

/** WCAG 2.2 A and AA, as far as a program can tell. */
export async function accessible(page: Page): Promise<void> {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

const SHOP = process.env.SHOP_URL ?? "http://localhost:3001";

/** Buys one in the shop, as a guest, and gives the order's number. */
export async function buy(browser: Browser, product: string, email: string): Promise<string> {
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
export async function openShop(page: Page): Promise<void> {
  await page.getByLabel("Merchant").selectOption({ label: "Taant Ghar" });
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByLabel("Merchant").locator("option:checked")).toHaveText("Taant Ghar");
}
