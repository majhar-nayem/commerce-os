import { expect, test } from "@playwright/test";
import { accessible, address, minor, pay, take } from "./shop";

test("a guest buys with a code, confirms with the bank, and gets an order number", async ({ page }) => {
  await take(page, "/products/tangail-saree?v=TANGAIL-SAREE-TEAL");
  await page.goto("/bag");
  await page.getByRole("link", { name: "Check out" }).click();
  await expect(page.locator(".totals .total dd")).toHaveText("৳3,280.00"); // 3,200 and 80 for the courier
  await page.getByLabel("Discount code").fill("nonsense");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("This code does not apply to your bag.")).toBeVisible();
  await page.getByLabel("Discount code").fill("welcome10");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator(".totals .total dd")).toHaveText("৳2,960.00"); // 320 off the goods
  await page.getByLabel("Same-week express").check();
  await expect(page.locator(".totals .total dd")).toHaveText("৳3,060.00");

  // What is missing is named, and what was typed stays.
  await page.getByLabel("Full name").fill("Nadia Rahman");
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByText("Enter an email address, like name@example.com.")).toBeVisible();
  await expect(page.getByLabel("Full name")).toHaveValue("Nadia Rahman");
  await accessible(page);
  await address(page);
  await page.getByRole("button", { name: "Continue to payment" }).click();

  await expect(page).toHaveURL(/\/checkout\/pay$/);
  await expect(page.getByRole("button", { name: "Pay ৳3,060.00" })).toBeEnabled();
  await accessible(page);
  await pay(page, "The bank asks me to confirm");
  await page.getByRole("button", { name: "Approve" }).click();

  await expect(page).toHaveURL(/\/order$/);
  await expect(page.locator(".totals .total dd")).toHaveText(/^\S{6,}$/);
  await expect(page.getByText("1 × Tangail cotton saree, Teal")).toBeVisible();
  await expect(page.getByRole("link", { name: "Bag 0 items" })).toBeVisible();
  await accessible(page);
});

test("a declined card and a refused confirmation cost nothing, and the same order can still be paid", async ({ page }) => {
  await take(page, "/products/khadi-stole?v=KHADI-STOLE-CLAY");
  await page.goto("/checkout");
  await address(page);
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await pay(page, "The card is declined");
  await expect(page.locator(".alert")).toContainText("declined");
  await pay(page, "The bank asks me to confirm");
  await page.getByRole("button", { name: "Refuse" }).click();
  await expect(page.locator(".alert")).toContainText("The payment did not go through, and nothing was charged.");
  await pay(page, "The payment goes through");
  await expect(page.getByRole("heading", { name: "Thank you. Your order is in." })).toBeVisible();
});

test("somebody who changes their mind gets the bag back, and a new checkout has the new amount", async ({ page }) => {
  await take(page, "/products/jute-market-bag?v=JUTE-MARKET-BAG-SMALL");
  await page.goto("/checkout");
  await address(page);
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByRole("button", { name: "Pay ৳730.00" })).toBeEnabled();
  await page.getByRole("button", { name: "Cancel and go back to your bag" }).click();
  await expect(page.getByRole("heading", { name: "Your bag" })).toBeVisible();
  await page.getByRole("spinbutton", { name: "Quantity of Jute market bag, Small" }).fill("2");
  await page.getByRole("button", { name: /^Update/ }).click();
  await expect(page.locator(".subtotal strong")).toHaveText("৳1,300.00");
  await page.getByRole("link", { name: "Check out" }).click();
  await address(page);
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByRole("button", { name: "Pay ৳1,380.00" })).toBeEnabled();

  // The bag says that a payment is open, and leads back to it.
  await page.goto("/bag");
  await page.getByRole("link", { name: "Go on to the payment" }).click();
  await expect(page.getByRole("button", { name: "Pay ৳1,380.00" })).toBeEnabled();
});

test("two shoppers want the last ones: the second is told, and pays nothing", async ({ browser }) => {
  const [first, second] = await Promise.all([browser.newPage(), browser.newPage()]);
  // Two are in stock.
  for (const page of [first, second]) {
    await page.goto("/products/nakshi-kantha-throw?v=NAKSHI-KANTHA-THROW-RUST");
    await page.getByLabel("Quantity").fill("2");
    await page.getByRole("button", { name: /^Add to bag/ }).click();
    await expect(page.getByRole("status")).toContainText("2 in your bag.");
    await page.goto("/checkout");
    await address(page);
  }
  await first.getByRole("button", { name: "Continue to payment" }).click();
  await expect(first.getByRole("button", { name: /^Pay / })).toBeEnabled();
  // Going back and on again puts the same two aside, not two more.
  await first.goto("/checkout");
  await address(first);
  await first.getByRole("button", { name: "Continue to payment" }).click();
  await expect(first.getByRole("button", { name: /^Pay / })).toBeEnabled();
  await second.getByRole("button", { name: "Continue to payment" }).click();
  await expect(second).toHaveURL(/\/bag$/); // where it can be put right
  await expect(second.getByText("Sold out. Remove it to go on.")).toBeVisible();
  await expect(second.getByRole("link", { name: "Check out" })).toHaveCount(0);

  await pay(first, "The payment goes through");
  await expect(first.getByRole("heading", { name: "Thank you. Your order is in." })).toBeVisible();
  expect(minor(await first.locator(".totals dd").last().textContent())).toBe(1_360_000); // over 5,000 the courier is free
});

test("somebody who pays and closes the page finds the order, and does not pay twice", async ({ page, context }) => {
  await take(page, "/products/lungi?v=LUNGI-BROWN");
  await page.goto("/checkout");
  await address(page);
  // A code that was typed and not applied still counts, once its total was seen.
  await page.getByLabel("Discount code").fill("WELCOME10");
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByText("Look at the total, then go on.")).toBeVisible();
  await expect(page.locator(".totals .total dd")).toHaveText("৳728.00"); // 720 less 72, and 80
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByRole("button", { name: "Pay ৳728.00" })).toBeEnabled();
  await page.route("**/checkout/return**", (r) => r.abort());
  await pay(page, "The payment goes through");
  await page.waitForTimeout(500);
  await page.close();

  const later = await context.newPage();
  // The provider tells the shop by itself.
  await expect(async () => {
    await later.goto("/bag");
    await expect(later.getByRole("heading", { name: "Thank you. Your order is in." })).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 30_000 });
  await expect(later.getByRole("link", { name: "Bag 0 items" })).toBeVisible();
});
