import Link from "next/link";
import { notFound } from "next/navigation";
import { account } from "@/lib/account";
import { countries } from "@/lib/countries";
import { AddressForm } from "@/ui/account";

export const metadata = { title: "Address" };

/** "new" is one that is not there yet. */
export default async function AddressPage({ params }: { params: Promise<{ id: string }> }) {
  const [{ id }, { addresses }] = [await params, await account()];
  const address = addresses.find((a) => a.id === id);
  if (address === undefined && id !== "new") notFound();
  return (
    <>
      <p className="back">
        <Link href="/account/addresses">All addresses</Link>
      </p>
      <h1>{address === undefined ? "Add an address" : "Change this address"}</h1>
      <AddressForm {...(address === undefined ? {} : { address })} first={addresses.length === 0} countries={countries()} />
    </>
  );
}
