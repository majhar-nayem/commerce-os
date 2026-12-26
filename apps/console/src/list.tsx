// Lists that grow by pages.
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { useSaid } from "./announce.js";
import { api, query } from "./api.js";
import { every } from "./cache.js";
import { Button } from "./ui.js";

type Page = Record<string, unknown> & { next?: string | null; next_after?: string };

/** `rows` is where the service puts them: "items" where it is not said. */
export function usePages<T, P = unknown>(key: readonly unknown[], path: string, params: Record<string, string>, rows = "items") {
  const q = useInfiniteQuery({
    queryKey: [...key, path, params],
    queryFn: ({ pageParam, signal }) => api<Page>(`${path}${query({ limit: 50, ...params, after: pageParam })}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (last) => last.next ?? last.next_after ?? undefined,
    placeholderData: keepPreviousData,
    refetchInterval: every(30_000),
  });
  const all = q.data?.pages.flatMap((p) => p[rows] as T[]) ?? [];
  useSaid(q.data === undefined || q.isPlaceholderData ? undefined : all.length === 0 ? "Nothing to show" : `${all.length} shown`, [JSON.stringify(params), all.length].join());
  return { q, rows: all, first: q.data?.pages[0] as P | undefined };
}

export const More = ({ q, n }: { q: { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => Promise<unknown> }; n: number }) => (
  <p className="quiet table-foot">
    {n} shown.{" "}
    {q.hasNextPage && (
      <Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
        Show more
      </Button>
    )}
  </p>
);

/** Every page of a list that is short by nature, such as the stock of one product, and the first page as it came. */
export async function readAll<T, P = unknown>(path: string, params: Record<string, string>, rows: string, signal: AbortSignal): Promise<{ all: T[]; first: P }> {
  const all: T[] = [];
  let first: Page | undefined;
  for (let after: string | null | undefined = ""; after !== undefined && after !== null; ) {
    const p: Page = await api<Page>(`${path}${query({ limit: 100, ...params, after })}`, { signal });
    first ??= p;
    all.push(...(p[rows] as T[]));
    after = p.next ?? p.next_after;
  }
  return { all, first: first as P };
}
