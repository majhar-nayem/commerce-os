// Who is signed in, to which tenant, and what they may do. The screens hide what a person's roles do
// not allow, for their convenience only: every service decides again.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, use, type ReactNode } from "react";
import { useLocation } from "react-router";
import { api, Problem, tenant } from "./api.js";
import type { Me, Merchant, Member } from "./types.js";
import { ActionError, Button, Center, ErrorNote, Loading, useAction } from "./ui.js";
import { plain } from "./words.js";

export interface Session {
  me: Me;
  merchants: Merchant[];
  /** Holds one of the roles over the merchant; without a merchant, over the whole tenant. */
  can: (roles: readonly string[], merchantID?: string) => boolean;
}
const Context = createContext<Session | undefined>(undefined);

export function useSession(): Session {
  const s = use(Context);
  if (s === undefined) {
    throw new Error("useSession outside of a session");
  }
  return s;
}

export const WORKERS = ["reconciler", "approver", "admin"];
export const APPROVERS = ["approver", "admin"];
/** May read what reconciliation found. */
export const RECON_READERS = ["viewer", "reconciler", "rule_author", "approver", "integrator", "admin"];
export const ORDER_MANAGERS = ["order_manager", "admin"];
export const REFUNDERS = ["order_manager", "support_agent", "support_lead", "admin"];
export const RECEIVERS = ["order_manager", "fulfilment_operator", "inventory_manager", "admin"];
/** May see who a shopper is. */
export const CONTACT_READERS = ["order_manager", "fulfilment_operator", "support_agent", "support_lead", "admin"];
export const AGENTS = ["support_agent", "support_lead", "admin"];
export const MERCHANDISERS = ["merchandiser", "admin"];
export const STOCK_MANAGERS = ["inventory_manager", "admin"];
/** Whose work touches what the shop sells; anybody else with a role can still open those pages. */
export const SHOP_STAFF = ["merchandiser", "inventory_manager", "order_manager", "fulfilment_operator", "support_agent", "support_lead", "admin"];
export const LEADS = ["support_lead", "admin"];

export const canWith = (me: Me) => (roles: readonly string[], merchantID?: string) =>
  me.roles.some((r) => roles.includes(r.role) && (r.merchant_id === null || r.merchant_id === merchantID));

export const signInURL = (path: string): string => `/auth/sign-in?return_to=${encodeURIComponent(path)}`;

export async function signOut(): Promise<void> {
  const res = await fetch("/auth/sign-out", { method: "POST", credentials: "same-origin" });
  if (!res.ok) {
    throw new Problem(res.status, "sign_out_failed", "You are still signed in: signing out did not work. Try again.");
  }
  const { sign_out_url: url } = (await res.json()) as { sign_out_url?: string };
  tenant.clear();
  // Anything read as this person goes with the page.
  window.location.assign(url ?? "/");
}

export function SessionGate({ children }: { children: ReactNode }) {
  const location = useLocation();
  const cache = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: ({ signal }) => api<Me>("me", { signal }), staleTime: 60_000, retry: (n, e) => n < 2 && e instanceof Problem && e.status !== 401 && (e.status === 0 || e.status >= 500) });
  const merchants = useQuery({
    queryKey: ["merchants"],
    queryFn: ({ signal }) => api<{ merchants: Merchant[] }>("merchants", { signal }),
    enabled: me.data !== undefined,
    staleTime: 60_000,
  });

  // Checked before the data: a session that ended leaves the last answers in the cache.
  const err = me.error;
  if (err instanceof Problem && err.status === 401) {
    if (err.code === "tenant_required") {
      const tenants = (err.extra.tenants ?? []) as string[];
      return (
        <Center title="Choose a workspace">
          <ul className="choices">
            {tenants.map((slug) => (
              <li key={slug}>
                <button
                  type="button"
                  onClick={() => {
                    tenant.set(slug);
                    cache.clear();
                    void me.refetch();
                  }}
                >
                  {slug}
                </button>
              </li>
            ))}
          </ul>
        </Center>
      );
    }
    if (err.code === "unauthenticated") {
      return <NotAMember onRetry={() => void me.refetch()} />;
    }
    return <SignIn path={location.pathname + location.search} />;
  }
  if (me.error !== null && me.data === undefined) {
    return (
      <Center title="The console cannot start">
        <ErrorNote error={me.error} onRetry={() => void me.refetch()} />
      </Center>
    );
  }
  if (merchants.error !== null && merchants.data === undefined) {
    return (
      <Center title="The console cannot start">
        <ErrorNote error={merchants.error} onRetry={() => void merchants.refetch()} />
      </Center>
    );
  }
  if (me.data === undefined || merchants.data === undefined) {
    return <Loading what="your workspace" />;
  }
  return <Context value={{ me: me.data, merchants: merchants.data.merchants, can: canWith(me.data) }}>{children}</Context>;
}

function SignIn({ path }: { path: string }) {
  const failed = new URLSearchParams(window.location.search).get("sign_in");
  return (
    <Center title="CommerceOS">
      {failed !== null && (
        <p className="note note-warn" role="alert">
          {failed === "expired" ? "That sign-in took too long, or was used already. Start again." : "Signing in did not work. Try again, or ask your admin."}
        </p>
      )}
      <p>Match every order, payment and payout, and work through the ones that do not agree.</p>
      <p>
        <a className="button primary" href={signInURL(failed === null ? path : "/")}>
          Sign in
        </a>
      </p>
    </Center>
  );
}

function NotAMember({ onRetry }: { onRetry: () => void }) {
  const out = useAction(signOut);
  return (
    <Center title="You are signed in, but not a member yet">
      <p>Open the invitation link you were sent. Without one, ask an admin of your workspace to invite the address you signed in with.</p>
      <div className="actions">
        <Button
          onClick={() => {
            tenant.clear();
            onRetry();
          }}
        >
          Try again
        </Button>
        <Button busy={out.isPending} onClick={() => out.mutate(undefined)}>
          Sign in as somebody else
        </Button>
      </div>
      <ActionError error={out.error} />
    </Center>
  );
}

/** Whoever acted and is not one of the staff, as the services write them: "system", "service:checkout", "customer:<id>". */
function otherActor(label: string): string {
  const [kind = "", id = ""] = label.split(":");
  return kind === "customer" ? "The customer" : kind === "system" || kind === "service" ? plain(id === "" ? kind : id) : label.replace(":", " ");
}

/** The people of a merchant, by id: what turns ids into names on every screen. */
export function useMembers(merchantID: string): { members: Member[]; name: (id: string | null, unknown?: string) => string } {
  const { me } = useSession();
  const q = useQuery({ queryKey: ["members", merchantID], queryFn: ({ signal }) => api<{ members: Member[] }>(`merchants/${merchantID}/members`, { signal }), staleTime: 60_000 });
  const members = q.data?.members ?? [];
  return {
    members,
    name: (id, unknown = "Somebody no longer here") => {
      if (id === null) {
        return "Nobody";
      }
      const bare = id.replace(/^(user|staff):/, ""); // as support and orders write a person in their timelines
      const who = members.find((m) => m.id === bare)?.display_name;
      if (bare === me.principal.id) {
        return `${who ?? "You"} (you)`;
      }
      return who ?? (bare === id && !/^[0-9a-f]{8}-/.test(id) ? otherActor(id) : unknown);
    },
  };
}
