import type { ReactNode } from "react";
import { signOut } from "@/app/account/actions";
import { account } from "@/lib/account";
import { AccountNav } from "@/ui/account";

export const metadata = { robots: { index: false } };

export default async function AccountLayout({ children }: { children: ReactNode }) {
  const me = await account();
  return (
    <div className="account">
      <div className="who">
        <p>
          Signed in as <strong>{me.name}</strong>
        </p>
        <form action={signOut}>
          <button type="submit" className="textual">
            Sign out
          </button>
        </form>
      </div>
      <AccountNav />
      {children}
    </div>
  );
}
