// Where somebody goes on to after signing in. It comes from the address, so it is anybody's word.
export const HOME = "/account";

/** A page of this shop, or the account. */
export function local(next: unknown): string {
  if (typeof next !== "string" || next.length > 500 || !/^\/[A-Za-z0-9/_.~?=&%+,:-]*$/.test(next)) return HOME;
  // As a browser reads it: "/.//elsewhere" is "//elsewhere", another site.
  const u = URL.parse(next, "http://here");
  return u === null || u.origin !== "http://here" || u.pathname.startsWith("//") ? HOME : u.pathname + u.search;
}

export function signInTo(next: string | null, over = false): string {
  const q = new URLSearchParams({ ...(over ? { over: "1" } : {}), next: local(next) });
  return `/sign-in?${q.toString()}`;
}
