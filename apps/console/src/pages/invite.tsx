// The end of an invitation: #token in the address (never sent to a server by the browser), kept for
// this tab while the person signs in, then given to platform once.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { api, Problem, tenant } from "../api.js";
import { signInURL } from "../session.js";
import { Button, Center, ErrorNote } from "../ui.js";

const KEY = "commerceos.invitation";

export function Invite() {
  const navigate = useNavigate();
  const cache = useQueryClient();
  const [token] = useState(() => {
    const inURL = window.location.hash.slice(1);
    if (inURL !== "") {
      sessionStorage.setItem(KEY, inURL);
    }
    return inURL === "" ? sessionStorage.getItem(KEY) : inURL;
  });
  useEffect(() => {
    // Out of the address bar and the history.
    window.history.replaceState(window.history.state, "", "/invite");
  }, []);
  const accept = useMutation({
    mutationFn: () => {
      tenant.clear();
      return api("invitations/accept", { method: "POST", body: { token } });
    },
    onSuccess: async () => {
      sessionStorage.removeItem(KEY);
      cache.clear();
      await navigate("/", { replace: true });
    },
  });
  if (token === null || !/^inv_[A-Za-z0-9_-]{43}$/.test(token)) {
    return (
      <Center title="This invitation link is not complete">
        <p>Open the whole link you were sent, or ask for a new one.</p>
      </Center>
    );
  }
  const signedOut = accept.error instanceof Problem && accept.error.code === "signed_out";
  return (
    <Center title="You are invited">
      {signedOut ? (
        <>
          <p>Sign in first, with the address the invitation was sent to.</p>
          <p>
            <a className="button primary" href={signInURL("/invite")}>
              Sign in
            </a>
          </p>
        </>
      ) : (
        <>
          <p>Accept it to join the workspace with the account you sign in with.</p>
          {accept.error !== null && <ErrorNote error={accept.error} />}
          <Button primary busy={accept.isPending} onClick={() => accept.mutate()}>
            Accept the invitation
          </Button>
        </>
      )}
    </Center>
  );
}
