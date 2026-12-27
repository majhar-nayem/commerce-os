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
