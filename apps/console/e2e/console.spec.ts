// The console in a browser against every real service: sign in at the identity provider, work an
// exception to its end with two people, and scan each page for accessibility faults.
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const password = process.env.DEMO_PASSWORD ?? "";

async function signIn(page: Page, who: string): Promise<void> {
  await page.getByRole("link", { name: "Sign in" }).click();
  await page.getByLabel("Username or email").fill(who);
  await page.locator("input[type=password]").fill(password);
  await page.getByRole("button", { name: "Sign In" }).click();
}

async function accessible(page: Page): Promise<void> {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

test.beforeAll(() => {
  expect(password, "DEMO_PASSWORD, from deploy/compose/.env").not.toBe("");
});

test("two people settle an exception, and the next run agrees", async ({ browser }) => {
  const rahim = await (await browser.newContext()).newPage();
  await rahim.goto("/");
  await signIn(rahim, "rahim");
  await expect(rahim.getByRole("heading", { name: "Exceptions" })).toBeVisible();
  await expect(rahim.locator("tbody tr")).toHaveCount(8);
  await accessible(rahim);

  await rahim.getByRole("row", { name: /ORD-1093/ }).getByRole("link").click();
  await expect(rahim.getByText("Amounts differ by more than the rule allows")).toBeVisible();
  await rahim.getByRole("button", { name: "Start work" }).click();
  await rahim.getByRole("checkbox", { name: /ch_1093/ }).check();
  await rahim.getByLabel("Reason").selectOption("agreed_discount");
  await rahim.getByLabel("Note").fill("150.00 off, agreed after the order was placed.");
  await accessible(rahim);
  await rahim.getByRole("button", { name: "Propose" }).click();
  await expect(rahim.getByText("Somebody else has to approve what you proposed.")).toBeVisible();
  const address = rahim.url();

  // Another person, by the same link, signed out at first.
  const farida = await (await browser.newContext()).newPage();
  await farida.goto(address);
  await signIn(farida, "farida");
  await farida.getByRole("button", { name: "Approve" }).click();
  await expect(farida.getByText("Settled by the decision below.")).toBeVisible({ timeout: 30_000 });
  await accessible(farida);

  // The other half of the pair closed with it, and the first person's page followed.
  await farida.getByRole("link", { name: "← Exceptions" }).click();
  await expect(farida.locator("tbody tr")).toHaveCount(6);
  await expect(rahim.getByText("Settled by the decision below.")).toBeVisible({ timeout: 35_000 });

  // The log has every step, from three services, and leads back to the exception.
  const amina = await (await browser.newContext()).newPage();
  await amina.goto("/settings/audit");
  await signIn(amina, "amina");
  for (const [who, what] of [
    ["Rahim", "exceptions.resolution.proposed"],
    ["Farida", "exceptions.resolution.approved"],
    ["Farida", "recon.directive.recorded"],
    ["System", "exceptions.resolution.applied"],
    ["Amina", "ingestion.import.uploaded"],
  ] as const) {
    // An entry reaches the log a moment after the act, so an early page is loaded again.
    await expect(async () => {
      const row = amina.getByRole("row", { name: what }).filter({ hasText: who }).first();
      if (!(await row.isVisible())) {
        await amina.reload();
      }
      await expect(row).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 30_000 });
  }
  await amina.getByRole("row", { name: "exceptions.resolution.approved" }).getByRole("link").click();
  await expect(amina.getByText("Settled by the decision below.")).toBeVisible();
});

test("a payout that does not add up shows where", async ({ page }) => {
  await page.goto("/");
  await signIn(page, "farida");
  await page.getByRole("link", { name: "Reconciliation" }).click();
  await page.locator("tbody a").last().click();
  await page.getByRole("button", { name: /Payouts/ }).click();
  const short = page.locator("details", { hasText: "po_509" });
  await expect(short).toContainText("Does not add up");
  await expect(short.getByRole("row", { name: /Difference/ })).toContainText("−250.00");
  await accessible(page);
});

test("in the dark and on a narrow screen nothing is out of reach", async ({ browser }) => {
  const page = await (await browser.newContext({ colorScheme: "dark", viewport: { width: 320, height: 700 } })).newPage();
  await page.goto("/");
  await signIn(page, "rahim");
  const fits = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await accessible(page);
  };
  await expect(page.locator("tbody tr").first()).toBeVisible();
  await fits();
  await page.getByRole("row", { name: /po_506/ }).getByRole("link").click();
  await expect(page.getByRole("heading", { name: "How the payout was made up" })).toBeVisible();
  await fits();
  await page.getByRole("link", { name: "Reconciliation" }).click();
  await page.locator("tbody a").last().click();
  await expect(page.getByRole("button", { name: /Payouts/ })).toBeVisible();
  await fits();
});

test("an admin sees the settings, and signing out ends it", async ({ page }) => {
  await page.goto("/settings/people");
  await signIn(page, "amina");
  await expect(page.getByText("rahim@demo.test")).toBeVisible();
  await accessible(page);
  await page.getByRole("button", { name: "Invite somebody…" }).click();
  await accessible(page);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  for (const name of ["Merchants", "API keys", "Audit log"]) {
    await page.getByRole("link", { name }).click();
    await expect(page.getByRole("heading", { name, level: 2 })).toBeVisible();
    await accessible(page);
  }
  await page.getByRole("button", { name: "Check that nothing was altered" }).click();
  await expect(page.getByText(/entries are intact and in order/)).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("link", { name: "Sign in" }).click();
  // The identity provider asks again, rather than letting the next person in as this one.
  await expect(page.getByLabel("Username or email")).toBeVisible();
});
