import { account } from "@/lib/account";
import { Password, Profile } from "@/ui/account";

export const metadata = { title: "Your details" };

export default async function DetailsPage() {
  const me = await account();
  return (
    <>
      <h1>Your details</h1>
      <p>
        You sign in with <strong>{me.email}</strong>.
      </p>
      <Profile name={me.name} phone={me.phone} />
      <h2>Change your password</h2>
      <Password email={me.email} />
    </>
  );
}
