import Link from "next/link";
import { account } from "@/lib/account";
import { countries } from "@/lib/countries";
import { Addresses, RemoveAddress } from "@/ui/account";

export const metadata = { title: "Your addresses" };

export default async function AddressesPage() {
  const { addresses } = await account();
  const names = new Map(countries().map((c) => [c.code, c.name]));
  return (
    <Addresses lines={addresses.map((a) => ({ id: a.id, name: a.line1 }))}>
      <h1>{addresses.length === 0 ? "No addresses yet" : "Your addresses"}</h1>
      {addresses.length === 0 ? <p>Save one, and the checkout fills itself in.</p> : null}
      <ul className="addresses">
        {addresses.map((a) => (
          <li key={a.id}>
            <address>
              <strong>{a.name}</strong>
              {[a.line1, a.line2, [a.city, a.postal_code].filter((x) => x !== "").join(" "), a.region, names.get(a.country) ?? a.country, a.phone]
                .filter((x) => x !== "")
                .map((x, i) => (
                  <span key={i}>{x}</span>
                ))}
            </address>
            {a.is_default ? <p className="hint">Used first at checkout</p> : null}
            <div className="acts">
              <Link href={`/account/addresses/${a.id}`} prefetch={false} aria-label={`Change ${a.line1}`}>
                Change
              </Link>
              <RemoveAddress id={a.id} about={a.line1} />
            </div>
          </li>
        ))}
      </ul>
      <p>
        <Link href="/account/addresses/new" className="button quiet" prefetch={false}>
          Add an address
        </Link>
      </p>
    </Addresses>
  );
}
