import Link from "next/link";
import { api, ApiError } from "@/lib/api";
import { TakeLink } from "@/ui/account";

export const metadata = { title: "Your password", robots: { index: false } };

/** Null when it was used, is too old, or never was one. */
async function look(link: string) {
  try {
    return await api.lookLink(link);
  } catch (err) {
    if (err instanceof ApiError && !err.passing) return null;
    throw err;
  }
}

/** Opened from the letter. Only looking uses nothing up: mail scanners follow links too. */
export default async function LinkPage({ searchParams }: { searchParams: Promise<{ t?: string | string[] }> }) {
  const { t } = await searchParams;
  const seen = typeof t === "string" && t.length <= 100 ? await look(t) : null;
  if (seen === null || typeof t !== "string") {
    return (
      <div className="narrow">
        <h1>This link no longer works</h1>
        <p>It was used already, or it is more than half an hour old.</p>
        <p>
          <Link href="/forgot" className="button">
            Send me a new one
          </Link>
        </p>
      </div>
    );
  }
  const isNew = seen.purpose === "register";
  return (
    <div className="narrow">
      <h1>{isNew ? "Create your account" : "Choose a new password"}</h1>
      {isNew ? null : <p>Everywhere you are signed in now, you will be signed out.</p>}
      <TakeLink link={t} email={seen.email} isNew={isNew} />
    </div>
  );
}
