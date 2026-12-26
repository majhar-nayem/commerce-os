import "server-only";
import { config } from "./config";

/** Where the shop delivers, by name. */
export function countries(): { code: string; name: string }[] {
  const names = new Intl.DisplayNames("en", { type: "region" });
  return config().countries.map((code) => ({ code, name: names.of(code) ?? code }));
}
