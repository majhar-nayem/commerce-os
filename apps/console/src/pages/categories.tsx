// The categories of a shop: a tree, kept as paths ("home.table"), which is what the shop filters by.
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, Problem } from "../api.js";
import { useMerchant } from "../merchant.js";
import { MERCHANDISERS, useSession } from "../session.js";
import type { Category } from "../types.js";
import { ActionError, Button, Dialog, Empty, ErrorNote, Field, Loading, showMissing, useAction, useIdempotencyKey, useTitle } from "../ui.js";
import { CatalogHead } from "./products.js";

export function useCategories(merchantID: string) {
  return useQuery({ queryKey: ["categories", merchantID], queryFn: ({ signal }) => api<{ categories: Category[] }>(`merchants/${merchantID}/categories`, { signal }).then((r) => r.categories), staleTime: 30_000 });
}

const parentOf = (path: string): string => path.split(".").slice(0, -1).join(".");
/** "For the home › Table" */
export function trail(c: Category, all: readonly Category[]): string {
  const parts = c.path.split(".");
  return parts.map((_, i) => all.find((x) => x.path === parts.slice(0, i + 1).join("."))?.name ?? parts[i]).join(" › ");
}
/** A word for the address, from a name: "Scarves & stoles" → "scarves-stoles". */
export const wordFrom = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export function Categories() {
  const merchant = useMerchant();
  const { can } = useSession();
  const [open, setOpen] = useState<{ edit?: Category; remove?: Category }>();
  useTitle("Categories");
  const q = useCategories(merchant.id);
  const may = can(MERCHANDISERS, merchant.id);
  return (
    <main>
      <CatalogHead>How shoppers find their way. A product can be in several.</CatalogHead>
      {may && (
        <div className="actions">
          <Button onClick={() => setOpen({})}>New category…</Button>
        </div>
      )}
      {q.isPending && <Loading what="categories" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined &&
        (q.data.length === 0 ? (
          <Empty title="No categories yet." />
        ) : (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Categories">
            <table>
              <thead>
                <tr>
                  <th scope="col">Category</th>
                  <th scope="col">In the address</th>
                  {may && <th scope="col">Do</th>}
                </tr>
              </thead>
              <tbody>
                {q.data.map((c) => {
                  const depth = c.path.split(".").length - 1;
                  return (
                    <tr key={c.id}>
                      <td style={{ paddingLeft: `${0.75 + depth * 1.5}rem` }}>
                        {c.name}
                        {depth > 0 && <span className="sr"> in {trail(c, q.data).split(" › ").slice(0, -1).join(" › ")}</span>}
                      </td>
                      <td>
                        <code>{c.path}</code>
                      </td>
                      {may && (
                        <td className="row-actions">
                          <Button onClick={() => setOpen({ edit: c })}>
                            Change…<span className="sr"> {c.name}</span>
                          </Button>
                          <Button className="plain" onClick={() => setOpen({ remove: c })}>
                            Delete…<span className="sr"> {c.name}</span>
                          </Button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
      {open !== undefined && open.remove === undefined && <Edit category={open.edit} all={q.data ?? []} onClose={() => setOpen(undefined)} />}
      {open?.remove !== undefined && <Remove category={open.remove} all={q.data ?? []} onClose={() => setOpen(undefined)} />}
    </main>
  );
}

function Edit({ category: opened, all, onClose }: { category: Category | undefined; all: Category[]; onClose: () => void }) {
  const merchant = useMerchant();
  // As it is by now; what was not touched here follows it.
  const category = opened === undefined ? undefined : (all.find((c) => c.id === opened.id) ?? opened);
  const [typedName, setName] = useState<string>();
  const [chosen, setParent] = useState<string>();
  const [typed, setWord] = useState<string>();
  const name = typedName ?? category?.name ?? "";
  const parent = chosen ?? (category === undefined ? "" : parentOf(category.path));
  const [tried, setTried] = useState(false);
  const key = useIdempotencyKey();
  const word = typed ?? category?.path.split(".").at(-1) ?? wordFrom(name);
  const path = parent === "" ? word : `${parent}.${word}`;
  const save = useAction(
    async () => {
      if (category === undefined) {
        const body = { name: name.trim(), path };
        return api(`merchants/${merchant.id}/categories`, { method: "POST", body, idempotencyKey: key(body) });
      }
      if (path !== category.path) {
        // Categories have no version, and a path names every category above: look again before moving it.
        const { categories } = await api<{ categories: Category[] }>(`merchants/${merchant.id}/categories`);
        if (categories.find((c) => c.id === category.id)?.path !== category.path) {
          throw new Problem(409, "moved_meanwhile", "Somebody moved or deleted it meanwhile. Look at where it is now, and save again.");
        }
      }
      return api(`categories/${category.id}`, { method: "PATCH", body: { ...(name.trim() === category.name ? {} : { name: name.trim() }), ...(path === category.path ? {} : { path }) } });
    },
    { said: "Saved", done: onClose },
  );
  const wrong = { name: name.trim() === "" ? "Give it a name." : undefined, word: /^[a-z0-9_-]{1,60}$/.test(word) ? undefined : "Small letters, digits and dashes only." };
  const moved = category !== undefined && path !== category.path;
  return (
    <Dialog title={category === undefined ? "New category" : `Change ${category.name}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (wrong.name !== undefined || wrong.word !== undefined) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (category !== undefined && !moved && name.trim() === category.name) {
            onClose();
          } else if (!save.isPending) {
            save.mutate(undefined);
          }
        }}
      >
        <Field label="Name" error={tried ? wrong.name : undefined}>
          {(p) => <input {...p} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} autoComplete="off" />}
        </Field>
        <Field label="Inside">
          {(p) => (
            <select {...p} value={parent} onChange={(e) => setParent(e.target.value)}>
              <option value="">Nothing: at the top</option>
              {all
                // Not into itself or what is below it.
                .filter((c) => category === undefined || (c.path !== category.path && !c.path.startsWith(`${category.path}.`)))
                .map((c) => (
                  <option key={c.id} value={c.path}>
                    {trail(c, all)}
                  </option>
                ))}
            </select>
          )}
        </Field>
        <Field label="In the address" hint="What the shop's links call it." error={tried ? wrong.word : undefined}>
          {(p) => <input {...p} value={word} maxLength={60} onChange={(e) => setWord(e.target.value)} autoComplete="off" spellCheck={false} />}
        </Field>
        {moved && <p className="note note-warn">Everything inside moves with it, and links to the old address stop working.</p>}
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending}>
          Save
        </Button>
      </form>
    </Dialog>
  );
}

function Remove({ category, all, onClose }: { category: Category; all: Category[]; onClose: () => void }) {
  const remove = useAction(() => api(`categories/${category.id}`, { method: "DELETE" }), { said: "Deleted", done: onClose });
  const parent = all.some((c) => c.path.startsWith(`${category.path}.`));
  return (
    <Dialog title={`Delete ${category.name}?`} onClose={onClose}>
      {parent ? (
        <p>There are categories inside it. Move or delete them first.</p>
      ) : (
        <>
          <p>Its products stay, but are no longer found under it. This cannot be undone.</p>
          <ActionError error={remove.error} />
          <div className="actions">
            <Button danger busy={remove.isPending} onClick={() => remove.mutate(undefined)}>
              Delete it
            </Button>
            <Button onClick={onClose}>Keep it</Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
