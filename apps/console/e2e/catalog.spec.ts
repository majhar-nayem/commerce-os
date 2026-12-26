// The catalog and the store room: a product from its draft to the shop and back, a code that takes
// something off, and the ledger of what came and went. It leaves no more on sale than it found.
import { expect, test, type Page } from "@playwright/test";
import { accessible, at, logged } from "./people";

const SHOP = process.env.SHOP_URL ?? "http://localhost:3001";
const small = { viewport: { width: 320, height: 700 }, colorScheme: "dark" as const };

const fits = async (page: Page) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
  await accessible(page);
};
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name });

test("a product is made, priced, stocked and sold, and withdrawn", async ({ browser }) => {
  test.setTimeout(180_000);
  const word = Date.now().toString(36);
  const title = `Nakshi runner ${word}`;

  const nasrin = await at(browser, "nasrin");
  await expect(nasrin.getByRole("heading", { name: "Catalog", level: 1 })).toBeVisible();
  await expect(nasrin.getByRole("link", { name: "Khadi stole" })).toBeVisible();
  await fits(nasrin);
  await nasrin.getByRole("link", { name: "New product" }).click();
  await nasrin.getByLabel("Title", { exact: true }).fill(title);
  await nasrin.getByLabel("Description").fill("Quilted by hand from three layers of old cotton.");
  await button(nasrin, "Add a choice").click();
  await nasrin.getByLabel("Choice 1", { exact: true }).fill("Colour");
  await nasrin.getByLabel("Values of choice 1").fill("Rust, Indigo");
  await nasrin.getByRole("group", { name: "Categories" }).getByRole("checkbox").first().check();
  await fits(nasrin);
  await button(nasrin, "Make the draft").click();
  await expect(nasrin.getByRole("heading", { name: title })).toBeVisible();
  const page = nasrin.url();
  const sale = nasrin.getByRole("complementary", { name: "On sale" });
  await expect(sale).toContainText("Rust has no price.");
  await expect(sale).toContainText("Rust is not kept in stock anywhere.");
  await fits(nasrin);

  // Pricing hears of the variants a moment later.
  await expect(async () => {
    await nasrin.reload();
    await button(nasrin, "Change prices…").click({ timeout: 5_000 });
    await expect(nasrin.getByLabel("Price of Indigo", { exact: true })).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 45_000 });
  await nasrin.getByLabel("Price of Rust", { exact: true }).fill("1800");
  await nasrin.getByLabel("Price of Indigo", { exact: true }).fill("1950.50");
  await nasrin.getByLabel("Price of Indigo before").fill("2200");
  await fits(nasrin);
  await button(nasrin, "Publish").click();
  await expect(nasrin.getByRole("dialog")).toHaveCount(0);
  await expect(nasrin.getByRole("region", { name: "Variants", exact: true }).last()).toContainText("1,950.50");

  // Stock is somebody else's work, on the same product.
  const jamal = await at(browser, "jamal", new URL(page).pathname);
  await expect(jamal.getByRole("heading", { name: title })).toBeVisible();
  await expect(button(jamal, "Change prices…")).toHaveCount(0);
  await button(jamal, /^Keep in stock… Indigo/).click();
  await jamal.getByLabel("Low at").fill("3");
  await fits(jamal);
  await button(jamal, "Keep it there").click();
  await button(jamal, "Goods came in…").click();
  await jamal.getByLabel("How many").fill("4");
  await jamal.getByLabel("Delivery or purchase order").fill("PO-1042");
  await button(jamal, "Put 4 on the shelf").click();
  await expect(jamal.getByRole("region", { name: "What happened to it" }).first()).toContainText("PO-1042");
  await button(jamal, "Correct the count…").click();
  await jamal.getByLabel("How many fewer").fill("1");
  await jamal.getByLabel("Why").fill("one was torn");
  await fits(jamal);
  await button(jamal, "Correct it").click();
  await expect(jamal.getByRole("cell", { name: /one was torn/ })).toBeVisible();
  await expect(jamal.locator(".page-head")).toContainText("Low");
  await fits(jamal);

  await nasrin.reload();
  await expect(sale).toContainText("Rust is not kept in stock anywhere.");
  await expect(sale).not.toContainText("Indigo");
  await nasrin.getByRole("button", { name: "Put on sale", exact: true }).click();
  await expect(nasrin.getByRole("heading", { name: "On sale", exact: true })).toBeVisible();

  const shopper = await (await browser.newContext()).newPage();
  const address = `${SHOP}/products/nakshi-runner-${word}`;
  await expect(async () => {
    await shopper.goto(`${address}?v=NAKSHI-RUNNER-${word.toUpperCase()}-INDIGO`);
    await expect(shopper.getByRole("heading", { name: title })).toBeVisible({ timeout: 2_000 });
    await expect(shopper.locator("main")).toContainText("1,950.50", { timeout: 2_000 });
    await expect(shopper.getByRole("button", { name: /^Add to bag/ })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 60_000 });

  await button(nasrin, "Withdraw it").click();
  await expect(nasrin.getByRole("heading", { name: "Not on sale" })).toBeVisible();
  await expect(async () => {
    expect((await shopper.goto(address))?.status()).toBe(404);
  }).toPass({ timeout: 60_000 });

  // Each of the three services said who did what.
  const amina = await at(browser, "amina", "/settings/audit");
  await expect(amina.getByRole("heading", { name: "Audit log" })).toBeVisible();
  await fits(amina);
  await logged(amina, "Nasrin", "pricing.price_list.prices_changed");
  await logged(amina, "Jamal", "inventory.stock_item.received");
  await logged(amina, "Jamal", "inventory.stock_item.adjusted");
  await logged(amina, "Nasrin", "catalog.product.archived");
  await amina.getByRole("row", { name: "catalog.product.archived" }).first().getByRole("link", { name: /^Product/ }).click();
  await expect(amina.getByRole("heading", { name: title })).toBeVisible();
});

test("prices, promotions and categories, on a small dark screen", async ({ browser }) => {
  test.setTimeout(120_000);
  const word = Date.now().toString(36);
  const nasrin = await at(browser, "nasrin", "/", small);
  await expect(nasrin.getByRole("heading", { name: "Catalog", level: 1 })).toBeVisible();
  await fits(nasrin);

  const tabs = nasrin.getByRole("navigation", { name: "Catalog" });
  await tabs.getByRole("link", { name: "Prices" }).click();
  await nasrin.getByLabel("SKU", { exact: true }).fill("khadi-stole");
  await button(nasrin, "Find").click();
  await expect(nasrin.getByRole("textbox", { name: /^Price of .* before$/ })).toHaveCount(2);
  const clay = nasrin.getByLabel("Price of KHADI-STOLE-CLAY", { exact: true });
  const was = await clay.inputValue();
  const other = was === "1200.00" ? "1150.00" : "1200.00"; // a run that broke off may have left either
  await clay.fill(other);
  await fits(nasrin);
  await button(nasrin, "Look over and publish…").click();
  await fits(nasrin);
  await button(nasrin, "Publish 1 price").click();
  await expect(nasrin.getByRole("dialog")).toHaveCount(0);
  await expect(clay).toHaveValue(other);
  // And back, for whoever comes after.
  await clay.fill(was);
  await button(nasrin, "Look over and publish…").click();
  await expect(nasrin.getByRole("dialog")).toContainText(other.replace("1", "1,"));
  await button(nasrin, "Publish 1 price").click();
  await expect(nasrin.getByRole("dialog")).toHaveCount(0);
  await nasrin.getByText(/^The sets of prices/).click();
  await fits(nasrin);

  await tabs.getByRole("link", { name: "Promotions" }).click();
  await expect(nasrin.getByRole("link", { name: "First order" })).toBeVisible();
  await expect(nasrin.locator("tbody")).toContainText("10% off the order");
  await fits(nasrin);
  await nasrin.getByRole("link", { name: "New promotion" }).click();
  await nasrin.getByLabel("Name").fill(`Season ${word}`);
  await nasrin.getByLabel("What they get").selectOption("amount_off");
  await nasrin.getByLabel("Amount off, in BDT").fill("150");
  await nasrin.getByLabel("Only for orders from, in BDT").fill("2000");
  await nasrin.getByLabel("Code", { exact: true }).fill(`SEASON-${word}`);
  await fits(nasrin);
  await button(nasrin, "Start it").click();
  await expect(nasrin.getByRole("heading", { name: `Season ${word}` })).toBeVisible();
  await expect(nasrin.getByRole("region", { name: "What it gives" })).toContainText("150.00 BDT off the order, from 2,000.00 BDT Running");
  await expect(nasrin.locator("tbody")).toContainText(`SEASON-${word}`);
  await fits(nasrin);
  await button(nasrin, "End it now").click();
  await expect(nasrin.getByRole("region", { name: "What it gives" })).toContainText("Ended");

  await tabs.or(nasrin.getByRole("link", { name: "← Promotions" })).first().click();
  await tabs.getByRole("link", { name: "Categories" }).click();
  await fits(nasrin);
});

test("the store room, on a small dark screen", async ({ browser }) => {
  const jamal = await at(browser, "jamal", "/", small);
  await expect(jamal.getByRole("heading", { name: "Stock", level: 1 })).toBeVisible();
  await jamal.getByLabel("Level").selectOption("low");
  await expect(jamal.getByText("Low", { exact: true }).last()).toBeVisible();
  await fits(jamal);
  await jamal.locator("tbody a").first().click();
  await expect(button(jamal, "Goods came in…")).toBeVisible();
  await fits(jamal);
  await jamal.getByRole("link", { name: "← Stock" }).click();
  await jamal.getByRole("link", { name: "Places" }).click();
  await expect(jamal.getByRole("heading", { name: "Tejgaon store room" })).toBeVisible();
  await button(jamal, "New place…").click();
  await fits(jamal);
});
