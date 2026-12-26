import "@fontsource-variable/anek-latin/wdth.css";
import "./styles.css";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import type { ReactNode } from "react";
import { config } from "@/lib/config";
import { held } from "@/lib/session";
import { categories, optional, shop } from "@/lib/shop";

export async function generateMetadata(): Promise<Metadata> {
  await cookies(); // never at build time: there is no shop to ask then
  const s = await optional(shop());
  const name = s?.name ?? "Shop";
  return { metadataBase: new URL(config().publicURL), title: { default: name, template: `%s · ${name}` }, ...(s === undefined ? {} : { openGraph: { siteName: name, type: "website" } }) };
}

export default async function Layout({ children }: { children: ReactNode }) {
  const [bag, customer] = [await held("bag"), await held("customer")];
  const [s, shelves] = await Promise.all([optional(shop()), optional(categories())]);
  const count = bag?.count ?? 0;
  return (
    <html lang="en">
      <body>
        <a className="skip" href="#main">
          Skip to the content
        </a>
        <header className="top">
          <div className="bar">
            <Link href="/" className="brand">
              {s?.name ?? "Shop"}
            </Link>
            <form role="search" action="/" className="search">
              <input type="search" name="q" placeholder="Search the shop" aria-label="Search the shop" maxLength={200} />
              <button type="submit">Search</button>
            </form>
            <Link href={customer === undefined ? "/sign-in" : "/account"} className="me" prefetch={false}>
              {customer === undefined ? "Sign in" : "Account"}
            </Link>
            <Link href="/bag" className="bag" prefetch={false}>
              Bag <span className="count">{count}</span>
              <span className="unseen">{count === 1 ? " item" : " items"}</span>
            </Link>
          </div>
          <nav aria-label="Categories">
            <Link href="/">Everything</Link>
            {shelves?.map((c) => (
              <Link key={c.path} href={`/?category=${encodeURIComponent(c.path)}`}>
                {c.name}
              </Link>
            ))}
          </nav>
        </header>
        <main id="main" tabIndex={-1}>
          {children}
        </main>
        <footer>
          <p>{s?.name ?? "This shop"} runs on CommerceOS, an open-source commerce platform.</p>
        </footer>
      </body>
    </html>
  );
}
