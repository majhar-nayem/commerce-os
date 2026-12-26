import { createContext, use } from "react";
import type { Account, Merchant } from "./types.js";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api.js";

/** The merchant in the address: every page below /m/:merchant is about this one. */
export const MerchantContext = createContext<Merchant | undefined>(undefined);

export function useMerchant(): Merchant {
  const m = use(MerchantContext);
  if (m === undefined) {
    throw new Error("useMerchant outside of a merchant's pages");
  }
  return m;
}

export function useAccounts(merchantID: string): { accounts: Account[]; accountName: (id: string) => string | undefined; error: Error | null } {
  const q = useQuery({ queryKey: ["accounts", merchantID], queryFn: ({ signal }) => api<{ accounts: Account[] }>(`merchants/${merchantID}/accounts`, { signal }), staleTime: 60_000 });
  const accounts = q.data?.accounts ?? [];
  return { accounts, accountName: (id) => accounts.find((a) => a.id === id)?.display_name, error: q.error };
}
