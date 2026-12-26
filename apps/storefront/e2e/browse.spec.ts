import { expect, test } from "@playwright/test";
import { accessible, take } from "./shop";

test("a shopper finds something and chooses its colour", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText("12 products")).toBeVisible();
  await accessible(page);

  await page.getByRole("searchbox", { name: "Search the shop" }).fill("gamcha");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByRole("heading", { name: "Results for “gamcha”" })).toBeVisible();
  await page.getByRole("link", { name: "Check gamcha" }).click();
  await expect(page.getByRole("heading", { name: "Check gamcha" })).toBeVisible();
  await expect(page.locator(".about .price")).toHaveText("৳350.00");
  await page.getByRole("link", { name: "Indigo" }).click();
  await expect(page).toHaveURL(/v=GAMCHA-INDIGO/);
  await expect(page.getByRole("link", { name: "Indigo" })).toHaveAttribute("aria-current", "true");
  await accessible(page);
});

test("filters and sorting are in the address, and what is gone says so", async ({ page }) => {
  await page.goto("/?category=wear&sort=price_asc");
  const prices = page.locator(".grid .price");
  await expect(page.getByRole("heading", { level: 1, name: "To wear" })).toBeVisible();
  await expect(prices.first()).toHaveText("৳350.00");
  await expect(page.locator(".grid li", { hasText: "Muslin handkerchief" })).toContainText("Sold out");
  await page.getByLabel("In stock only").check();
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page).toHaveURL(/in_stock=1/);
  await expect(page.getByText("Muslin handkerchief")).toHaveCount(0);

  await page.goto("/products/muslin-handkerchief");
  await expect(page.getByText("Sold out.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Add to bag/ })).toHaveCount(0);

  await page.goto("/?q=teapot");
  await expect(page.getByText("We have nothing that matches “teapot”.")).toBeVisible();
  const gone = await page.goto("/products/teapot");
  expect(gone?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "There is nothing here" })).toBeVisible();
  await accessible(page);
});

test("the bag keeps count, and its cookie is out of reach of scripts", async ({ page, context }) => {
  await take(page, "/products/lungi?v=LUNGI-BROWN");
  await take(page, "/products/table-napkins");
  await expect(page.getByRole("link", { name: "Bag 2 items" })).toBeVisible();
  await page.getByRole("link", { name: "See your bag" }).click();
  await page.getByRole("spinbutton", { name: "Quantity of Fine check lungi, Brown" }).fill("3");
  await page.getByRole("button", { name: "Update Fine check lungi, Brown" }).click();
  await expect(page.locator(".subtotal strong")).toHaveText("৳2,700.00"); // 3 × 720 + 540
  await accessible(page);
  await page.getByRole("button", { name: "Remove Table napkins, set of four" }).click();
  await expect(page.getByRole("link", { name: "Table napkins" })).toHaveCount(0);
  await expect(page.getByText("Table napkins, set of four is out of your bag.")).toBeFocused();
  await expect(page.getByRole("link", { name: "Bag 3 items" })).toBeVisible();

  const bag = (await context.cookies()).find((c) => c.name === "bag");
  expect(bag).toMatchObject({ httpOnly: true, sameSite: "Lax" });
  expect(await page.evaluate(() => document.cookie)).toBe("");
});

test("without scripts the bag still works", async ({ browser }) => {
  const page = await (await browser.newContext({ javaScriptEnabled: false })).newPage();
  await page.goto("/products/khadi-stole");
  await page.getByRole("button", { name: /^Add to bag/ }).click();
  await page.goto("/bag");
  await page.getByRole("spinbutton").fill("2");
  await page.getByRole("button", { name: /^Update/ }).click();
  await expect(page.locator(".subtotal strong")).toHaveText("৳2,300.00");
  await page.getByRole("button", { name: /^Remove/ }).click();
  await expect(page.getByRole("heading", { name: "Your bag is empty" })).toBeVisible();
});

for (const [name, use] of Object.entries({ "a small phone": { viewport: { width: 320, height: 640 } }, "the dark": { colorScheme: "dark" as const } })) {
  test.describe(`in ${name}`, () => {
    test.use(use);
    test("every page reads and fits", async ({ page }) => {
      await take(page, "/products/block-print-cushion");
      for (const path of ["/", "/products/block-print-cushion", "/bag", "/checkout"]) {
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        await accessible(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${path} is too wide`).toBeLessThanOrEqual(0);
      }
    });
  });
}
