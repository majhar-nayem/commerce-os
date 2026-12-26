import { expect, test, type Page } from "@playwright/test";
import { accessible, letter, pay, take } from "./shop";

const PASSWORD = "three warm rotis";
const someone = (): string => `nadia.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;

/** An account, made the way a shopper makes one. */
async function join(page: Page, email: string): Promise<void> {
  await page.goto("/join");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send me the email" }).click();
  await expect(page.getByRole("status").filter({ hasText: email })).toContainText("We sent an email to");
  await page.goto(await letter(email));
  await page.getByLabel("Your name").fill("Nadia Rahman");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "No orders yet" })).toBeVisible();
}

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("a guest's bag comes along into a new account; the order is kept there and can be cancelled", async ({ page }) => {
  const email = someone();
  await take(page, "/products/lungi?v=LUNGI-BROWN"); // above 1,000 the money goes back only when somebody of the staff agrees
  await join(page, email);
  await accessible(page);
  await expect(page.getByRole("link", { name: "Bag 1 item" })).toBeVisible();

  // Its first address, kept while buying.
  await page.goto("/checkout");
  await expect(page.getByLabel("Email")).toHaveValue(email);
  await expect(page.getByLabel("Full name")).toHaveValue("Nadia Rahman");
  await page.getByLabel("Street and house number").fill("12 Lake Road");
  await page.getByLabel("City or town").fill("Dhaka");
  await page.getByLabel("Keep this address in my account").check();
  await accessible(page);
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await pay(page, "The payment goes through");
  await expect(page.getByRole("heading", { name: "Thank you. Your order is in." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Bag 0 items" })).toBeVisible();
  const number = (await page.locator(".totals .total dd").textContent()) ?? "";

  await page.getByRole("link", { name: "your account", exact: true }).click();
  await accessible(page);
  await page.getByRole("link", { name: number }).click();
  await expect(page.getByRole("heading", { name: `Order ${number}` })).toBeVisible();
  await expect(page.getByText("Being prepared")).toBeVisible();
  await accessible(page);
  await page.getByText("Cancel this order").click();
  await page.getByRole("button", { name: "Yes, cancel it" }).click();
  await expect(page.getByText("We are cancelling it.")).toBeVisible();
  await expect(async () => {
    await page.reload();
    await expect(page.locator(".facts")).toContainText("Cancelled", { timeout: 1_000 });
    await expect(page.locator(".facts")).toContainText("Paid back", { timeout: 1_000 });
  }).toPass({ timeout: 45_000 });
  await expect(page.getByText("Cancel this order")).toHaveCount(0);

  // What was bought is not in the next bag, and the address is there to be used again.
  await take(page, "/products/jute-market-bag?v=JUTE-MARKET-BAG-SMALL");
  await expect(page.getByRole("link", { name: "Bag 1 item" })).toBeVisible();
  await page.goto("/checkout");
  await expect(page.getByLabel("Your addresses")).toContainText("12 Lake Road");
  await expect(page.getByLabel("Street and house number")).toHaveValue("12 Lake Road");
  await page.getByLabel("Your addresses").selectOption({ label: "Another address" });
  await expect(page.getByLabel("Street and house number")).toHaveValue("");
});

test("the bag is there on another device; a new password ends every session, and a letter opens only once", async ({ page, browser }) => {
  const email = someone();
  await join(page, email);
  await take(page, "/products/lungi?v=LUNGI-BROWN");

  const other = await browser.newContext();
  const phone = await other.newPage();
  await phone.goto("/account/details");
  await expect(phone).toHaveURL(/\/sign-in\?next=%2Faccount%2Fdetails$/);
  await accessible(phone);
  await signIn(phone, email, "not the password");
  await expect(phone.locator(".alert")).toContainText("That email and password do not go together.");
  await expect(phone.getByLabel("Email")).toHaveValue(email);
  await signIn(phone, email.toUpperCase(), PASSWORD);
  await expect(phone.getByRole("heading", { name: "Your details" })).toBeVisible();
  await expect(phone.getByRole("link", { name: "Bag 1 item" })).toBeVisible();
  await phone.goto("/bag");
  await expect(phone.getByRole("spinbutton", { name: /^Quantity of/ })).toHaveValue("1");

  // The same letter as for joining, to somebody the shop knows.
  await phone.goto("/forgot");
  await phone.getByLabel("Email").fill(email);
  await phone.getByRole("button", { name: "Send me the link" }).click();
  await expect(phone.getByText("We sent an email to")).toBeVisible();
  const link = await letter(email, 2);
  await phone.goto(link);
  await expect(phone.getByLabel("Email")).toHaveValue(email);
  await phone.getByLabel("New password").fill("short");
  await phone.getByRole("button", { name: "Save and sign in" }).click();
  await expect(phone.getByText("Use at least 10 characters.")).toBeVisible();
  await accessible(phone);
  await phone.getByLabel("New password").fill("a different blue door");
  await phone.getByRole("button", { name: "Save and sign in" }).click();
  await expect(phone.getByRole("heading", { name: "No orders yet" })).toBeVisible();
  await phone.goto(link);
  await expect(phone.getByRole("heading", { name: "This link no longer works" })).toBeVisible();

  await page.goto("/bag");
  await expect(page.getByText("You were signed out")).toBeVisible();
  await signIn(page, email, "a different blue door");
  await expect(page).toHaveURL(/\/bag$/);
  await expect(page.getByRole("heading", { name: "Your bag", exact: true })).toBeVisible();
  await page.goto("/account");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Bag 0 items" })).toBeVisible();
  await other.close();
});

test("addresses and details are changed without any script", async ({ browser }) => {
  const email = someone();
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/join");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send me the email" }).click();
  await page.goto(await letter(email));
  await page.getByLabel("Your name").fill("Nadia Rahman");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();

  const add = async (line1: string, first = false) => {
    await page.goto("/account/addresses/new");
    await page.getByLabel("Full name").fill("Nadia Rahman");
    await page.getByLabel("Street and house number").fill(line1);
    if (first) await page.getByLabel("Use this address first at checkout").check();
    await page.getByRole("button", { name: "Save address" }).click();
    await expect(page.getByText("Enter the city or town.")).toBeVisible();
    if (first) await expect(page.getByLabel("Use this address first at checkout")).toBeChecked();
    await expect(page.getByLabel("Street and house number")).toHaveValue(line1);
    await page.getByLabel("City or town").fill("Sylhet");
    await page.getByRole("button", { name: "Save address" }).click();
    await expect(page.getByRole("heading", { name: "Your addresses" })).toBeVisible();
  };
  await add("1 Tea Garden Lane");
  await add("2 River Road", true);
  // A checkout that comes back has what was typed, not the saved address again.
  await page.goto("/products/lungi?v=LUNGI-BROWN");
  await page.getByRole("button", { name: /^Add to bag/ }).click();
  await page.goto("/checkout");
  await expect(page.getByLabel("Street and house number")).toHaveValue("2 River Road");
  await page.getByLabel("Street and house number").fill("3 Hill Road");
  await page.getByLabel("City or town").fill("");
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByText("Enter the city or town.")).toBeVisible();
  await expect(page.getByLabel("Street and house number")).toHaveValue("3 Hill Road");
  await page.goto("/account/addresses");
  await expect(page.locator(".addresses li", { hasText: "2 River Road" })).toContainText("Used first at checkout");
  await page.getByRole("button", { name: "Remove 2 River Road" }).click();
  await expect(page.locator(".addresses li")).toHaveCount(1);

  await page.goto("/account/details");
  await page.getByLabel("Phone (optional)").fill("+880 1700 000000");
  await page.getByRole("button", { name: "Save details" }).click();
  await page.goto("/account/details");
  await expect(page.getByLabel("Phone (optional)")).toHaveValue("+880 1700 000000");
  await context.close();
});

test("somebody else's order and a made-up link show nothing", async ({ page }) => {
  await join(page, someone());
  await page.goto("/account/orders/01a2b0a4-4d1d-7793-a635-470000000001");
  await expect(page.getByRole("heading", { name: /Order/ })).toHaveCount(0);
  await page.goto("/account/link?t=made-up");
  await expect(page.getByRole("heading", { name: "This link no longer works" })).toBeVisible();
  await page.goto("/sign-in?next=//evil.example/");
  await expect(page.locator('input[name="next"]')).toHaveValue("/account");
});
