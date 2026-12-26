import Link from "next/link";
import { AskLink } from "@/ui/account";

export const metadata = { title: "Create an account", robots: { index: false } };

export default function JoinPage() {
  return (
    <div className="narrow">
      <h1>Create an account</h1>
      <p>See your orders, keep your addresses, and find your bag on every device. We start with an email, to know that the address is yours.</p>
      <AskLink>Send me the email</AskLink>
      <p>
        Have an account? <Link href="/sign-in">Sign in</Link>
      </p>
    </div>
  );
}
