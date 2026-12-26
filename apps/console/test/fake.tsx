// The console over a fake API: answers by method and path, and what was sent.
import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { App } from "../src/app.js";
import { newCache } from "../src/cache.js";

export interface Sent {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}
export type Answer = unknown | ((sent: Sent) => unknown);
export class Fail {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {}
}

export const M = "00000000-0000-7000-8000-00000000000a";
export const ME = "00000000-0000-7000-8000-0000000000f1";
export const OTHER = "00000000-0000-7000-8000-0000000000f2";
export const RUN = "00000000-0000-7000-8000-0000000000b1";
export const ORDER = "00000000-0000-7000-8000-0000000000c1";
export const TXN = "00000000-0000-7000-8000-0000000000c2";
export const EXC = "00000000-0000-7000-8000-0000000000e1";

export const me = (role = "reconciler") => ({
  principal: { type: "user", id: ME, email: "me@demo.test", display_name: "Mina" },
  tenant: { id: "t", slug: "demo", name: "Demo" },
  roles: [{ role, merchant_id: role === "admin" ? null : M }],
});

export const exception = (o: Record<string, unknown> = {}) => ({
  id: EXC,
  merchant_id: M,
  scope_id: "s",
  type: "unmatched_order",
  severity: "high",
  status: "investigating",
  amount: { amount_minor: "330478", currency: "BDT" },
  subjects: [{ kind: "order", id: ORDER, account_id: "a1", external_id: "ORD-1", revision: 1 }],
  finding_kind: "unmatched_order",
  finding_reason: "candidates_rejected",
  age_days: 15,
  occurrence_count: 1,
  last_run_id: RUN,
  first_seen_at: "2026-12-20T00:00:00Z",
  last_seen_at: "2026-12-20T00:00:00Z",
  assignee_user_id: ME,
  snoozed_until: null,
  current_resolution_id: null,
  closed_reason: null,
  closed_at: null,
  opened_at: "2026-12-20T00:00:00Z",
  version: 4,
  ...o,
});

const item = (record_id: string, kind: string, amount: number) => ({ record_id, revision: 1, kind, account_id: "a1", outcome: "unmatched", amount_minor: amount, currency: "BDT", variance_minor: 0, age_days: 15 });

const record = (id: string, external_id: string, extra: object) => ({ record: { id, kind: "order", account_id: "a1", external_id, identity: "provider", revision: 1, currency: "BDT", ingested_at: "2026-12-20T00:00:00Z", ...extra }, current_revision: 1, revisions: [] });

export const base = (): Record<string, Answer> => ({
  "GET me": me(),
  "GET merchants": { merchants: [{ id: M, name: "Shop", timezone: "Asia/Dhaka", reporting_currency: "BDT", approval_threshold_minor: "100000", review_variance_threshold_minor: "0", status: "active", version: 1 }] },
  [`GET merchants/${M}/members`]: { members: [{ id: ME, display_name: "Mina", roles: ["reconciler"] }, { id: OTHER, display_name: "Omar", roles: ["approver"] }] },
  [`GET merchants/${M}/accounts`]: { accounts: [] },
  "GET exceptions": { exceptions: [exception()], next_cursor: null },
  [`GET exceptions/${EXC}`]: { exception: exception(), occurrences: [], comments: [], resolutions: [] },
  "GET investigations": new Fail(503, "not_configured"),
  [`GET runs/${RUN}/items`]: { items: [item(ORDER, "order", 330478), item(TXN, "provider_transaction", 315478)], next_after: "" },
  [`GET runs/${RUN}/items/${ORDER}`]: {
    item: item(ORDER, "order", 330478),
    trace: { id: "t", reason: "candidates_rejected", detail: { candidates: [{ record_id: TXN, rule_key: "r", amount_gap_minor: -15000, date_gap_hours: 0, failed: "amount_tolerance" }] } },
    counterpart_count: 0,
    compared: [item(TXN, "provider_transaction", 315478)],
  },
  [`GET records/${ORDER}`]: record(ORDER, "ORD-1", { order: { ordered_at: "2026-12-10T00:00:00Z", amount_minor: "330478", merchant_status: "paid" } }),
  [`GET records/${TXN}`]: record(TXN, "ch_1", { kind: "provider_transaction", provider_transaction: { occurred_at: "2026-12-10T00:00:00Z", kind: "capture", amount_minor: "315478", fee_minor: "-100", net_minor: "315378" } }),
});

export function open(path: string, answers: Record<string, Answer>): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const s: Sent = {
        method: init.method ?? "GET",
        path: url.replace("/api/v1/", ""),
        body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
        headers: init.headers as Record<string, string>,
      };
      sent.push(s);
      const found = answers[`${s.method} ${s.path.split("?")[0]}`];
      const a = typeof found === "function" ? await (found as (x: Sent) => unknown)(s) : (found ?? new Fail(404, "not_found"));
      return a instanceof Fail ? new Response(JSON.stringify({ status: a.status, code: a.code, detail: a.code, ...a.extra }), { status: a.status }) : new Response(JSON.stringify(a));
    }),
  );
  window.history.replaceState(null, "", path);
  render(
    <QueryClientProvider client={newCache(0)}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return sent;
}
