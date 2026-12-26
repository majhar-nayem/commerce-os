import Link from "next/link";
import { AskLink } from "@/ui/account";

export const metadata = { title: "Choose a new password", robots: { index: false } };

export default function ForgotPage() {
  return (
    <div className="narrow">
      <h1>Choose a new password</h1>
      <p>Tell us the email address of your account. We send a link to it that lets you choose another password.</p>
      <AskLink>Send me the link</AskLink>
      <p>
        <Link href="/sign-in">Back to signing in</Link>
      </p>
    </div>
  );
}
