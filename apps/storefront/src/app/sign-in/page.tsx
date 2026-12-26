import Link from "next/link";
import { signOut } from "@/app/account/actions";
import { local } from "@/lib/next";
import { SignIn } from "@/ui/account";

export const metadata = { title: "Sign in", robots: { index: false } };

export default async function SignInPage({ searchParams }: { searchParams: Promise<{ next?: string | string[]; over?: string }> }) {
  const { next, over } = await searchParams;
  return (
    <div className="narrow">
      <h1>Sign in</h1>
      {over === "1" ? (
        <div className="notice">
          <p>You were signed out: it was a while ago, or your password was changed.</p>
          <form action={signOut}>
            <button type="submit" className="textual">
              Go on without signing in
            </button>
          </form>
        </div>
      ) : null}
      <SignIn next={local(next)} />
      <p>
        <Link href="/forgot">Forgot your password?</Link>
      </p>
      <p>
        New here? <Link href="/join">Create an account</Link>
      </p>
    </div>
  );
}
