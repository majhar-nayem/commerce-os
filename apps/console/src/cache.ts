import { QueryCache, QueryClient } from "@tanstack/react-query";
import { Problem } from "./api.js";

const temporary = (err: unknown): boolean => err instanceof Problem && (err.status === 0 || err.status >= 500) && err.code !== "not_configured" && err.code !== "unreadable_amount";

export function newCache(retries = 2): QueryClient {
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (err, q) => {
        // Whichever request finds out that the session ended, the whole console has to know.
        if (err instanceof Problem && err.status === 401 && q.queryKey[0] !== "me") {
          void client.invalidateQueries({ queryKey: ["me"] });
        }
      },
    }),
    // Again only when the server could not answer; a refusal stays one.
    defaultOptions: { queries: { staleTime: 5_000, retry: (n, err) => n < retries && temporary(err) } },
  });
  return client;
}

/** Asks again every so often, once there is something to keep current: a failed first read waits for the reader. */
export const every =
  <D>(ms: number | ((data: D) => number | false)) =>
  (q: { state: { data?: unknown } }): number | false =>
    q.state.data === undefined ? false : typeof ms === "number" ? ms : ms(q.state.data as D);
