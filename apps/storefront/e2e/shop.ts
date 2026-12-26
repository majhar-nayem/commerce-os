import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/** WCAG 2.2 A and AA, as far as a program can tell. The payment form is the provider's own page. */
export async function accessible(page: Page): Promise<void> {
  const r = await new AxeBuilder({ page }).exclude("iframe").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

/** Puts one in the bag, from its page. */
export async function take(page: Page, address: string): Promise<void> {
  await page.goto(address);
  await page.getByRole("button", { name: /^Add to bag/ }).click();
  await expect(page.getByRole("status")).toContainText("In your bag.");
}

export async function address(page: Page): Promise<void> {
  await page.getByLabel("Email").fill("nadia@example.com");
  await page.getByLabel("Full name").fill("Nadia Rahman");
  await page.getByLabel("Street and house number").fill("12 Lake Road");
  await page.getByLabel("City or town").fill("Dhaka");
}

type Answer = "The payment goes through" | "The bank asks me to confirm" | "The card is declined";
/** Chooses how the sandbox answers, and pays. */
export async function pay(page: Page, answer: Answer): Promise<void> {
  await page.frameLocator('iframe[title="Secure payment form"]').getByLabel(answer).check();
  await page.getByRole("button", { name: /^Pay / }).click();
}

/** "৳1,250.00" → 125000. */
export const minor = (text: string | null): number => Number((text ?? "").replaceAll(/[^0-9]/g, ""));

const MAIL = process.env.MAIL_URL ?? "http://localhost:8025";
/** The link in the newest letter to somebody, once they have had this many. */
export async function letter(to: string, count = 1): Promise<string> {
  let link = "";
  await expect(async () => {
    const found = (await (await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`)).json()) as { messages: { ID: string }[] };
    expect(found.messages).toHaveLength(count);
    const { Text } = (await (await fetch(`${MAIL}/api/v1/message/${found.messages[0]?.ID ?? ""}`)).json()) as { Text: string };
    link = /https?:\/\/\S+\/account\/link\?t=\S+/.exec(Text)?.[0] ?? "";
    expect(link).not.toBe("");
  }).toPass({ timeout: 30_000 });
  return link;
}
