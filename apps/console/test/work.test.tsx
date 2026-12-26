// The orders and support workspaces.
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFrom } from "../src/pages/support-setup.js";
import { findBy } from "../src/pages/tickets.js";
import { type Answer, base, Fail, M, me, ME, open, ORDER, OTHER } from "./fake.js";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.scrollTo = () => undefined;
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const as = (...roles: string[]) => ({ ...me(), roles: roles.map((role) => ({ role, merchant_id: M })) });
const row = { id: ORDER, order_number: "TG-1001", currency: "BDT", total_minor: "250000", order_status: "placed", payment_status: "captured", fulfilment_status: "unfulfilled", placed_at: "2026-12-20T00:00:00Z" };
const line = { line_no: 1, sku: "S-1", title: "Blue saree", quantity: 2, unit_price_minor: "125000", total_minor: "250000", fulfilled_qty: 0, cancelled_qty: 0, returned_qty: 0 };
const refund = (o: object = {}) => ({ id: "r1", order_id: ORDER, source: "partial", return_id: null, destination: "original_tender", amount_minor: "120000", reason: "torn at the hem", requested_by: OTHER, requires_approval: true, approved_by: null, status: "pending_approval", created_at: "2026-12-21T00:00:00Z", allocations: [], ...o });
const order = (o: object = {}) => ({
  ...row, merchant_id: M, customer_id: null, tax_inclusive: true, subtotal_minor: "250000", discount_minor: "0", shipping_minor: "0", tax_minor: "17442", fulfilment_method: "ship",
  lines: [line], tenders: [{ tender_index: 0, kind: "card", amount_minor: "250000", authorised_minor: "250000", captured_minor: "250000", refunded_minor: "0", voided: false }],
  refundable_minor: "250000", returnable_until: null, cancellation: null, returns: [], refunds: [], shipments: [], captures: [], timeline: [], ...o,
});
const page = `/m/${M}/orders/${ORDER}`;
const on = (who: object, o: object = {}, more: Record<string, Answer> = {}): Record<string, Answer> => ({ ...base(), "GET me": who, [`GET orders/${ORDER}`]: order(o), [`POST merchants/${M}/tickets/search`]: { items: [] }, ...more });
const posted = (sent: ReturnType<typeof open>, path: string) => sent.filter((s) => s.method !== "GET" && s.path === path);

describe("where somebody starts", () => {
  it.each([
    ["reconciler", "Exceptions", ["Exceptions", "Reconciliation", "Orders"]],
    ["support_agent", "Tickets", ["Orders", "Tickets", "Catalog", "Stock"]],
    ["order_manager", "Orders", ["Orders", "Catalog", "Stock"]],
    ["merchandiser", "Catalog", ["Orders", "Catalog", "Stock"]],
    ["inventory_manager", "Stock", ["Orders", "Catalog", "Stock"]],
  ])("a %s starts at %s and is shown what they may open", async (role, heading, links) => {
    open("/", { ...base(), "GET me": as(role), [`GET merchants/${M}/orders`]: { items: [], next: null }, [`GET merchants/${M}/tickets`]: { items: [], next: null } });
    await screen.findByRole("heading", { name: heading, level: 1 });
    const nav = within(screen.getByRole("navigation", { name: "Main" }));
    expect(nav.getAllByRole("link").map((l) => l.textContent).filter((t) => t !== "Settings")).toEqual(links);
  });
});

describe("orders", () => {
  it("finds one by its number, from the address too, and sends nothing that is no number", async () => {
    const sent = open(`/m/${M}/orders?status=placed`, { ...base(), "GET me": as("order_manager"), [`GET merchants/${M}/orders`]: { items: [row], next: null } });
    await userEvent.type(await screen.findByLabelText("Order number"), "what?{Enter}");
    expect(screen.getByRole("alert").textContent).toMatch(/letters, digits/);
    await userEvent.clear(screen.getByLabelText("Order number"));
    await userEvent.type(screen.getByLabelText("Order number"), "#tg-1001{Enter}");
    await waitFor(() => expect(sent.at(-1)?.path).toContain("order_number=TG-1001"));
    expect(sent.at(-1)?.path).toContain("status=placed");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refunds an amount up to what is left, once per content", async () => {
    // The first answer is lost, although the refund was made: what is read again shows it.
    let tries = 0;
    const sent = open(page, on(as("order_manager"), {}, {
      [`GET orders/${ORDER}`]: () => order(tries === 0 ? {} : { refunds: [refund({ status: "processing" })] }),
      [`POST orders/${ORDER}/refunds`]: () => (++tries === 1 ? new Fail(503, "busy") : {}),
    }));
    await userEvent.click(await screen.findByRole("button", { name: "Refund…" }));
    const d = within(screen.getByRole("dialog"));
    await userEvent.type(d.getByLabelText(/^Amount/), "2500.01");
    await userEvent.type(d.getByLabelText("Reason"), "torn");
    await userEvent.click(d.getByRole("button", { name: "Ask for the refund" }));
    expect(d.getByText(/At most 2,500\.00/, { selector: ".field-error, .field-error *" })).toBeTruthy();
    expect(posted(sent, `orders/${ORDER}/refunds`)).toEqual([]);
    await userEvent.clear(d.getByLabelText(/^Amount/));
    await userEvent.type(d.getByLabelText(/^Amount/), "1250.5");
    await userEvent.click(d.getByRole("button", { name: "Ask for the refund" }));
    await d.findByText("busy");
    await userEvent.click(d.getByRole("button", { name: "Ask for the refund" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const both = posted(sent, `orders/${ORDER}/refunds`);
    expect(both.map((s) => s.body)).toEqual(Array(2).fill({ amount_minor: "125050", goodwill: false, reason: "torn", currency: "BDT" }));
    expect(both[0]?.headers["idempotency-key"]).toBe(both[1]?.headers["idempotency-key"]);

    // Asked for again after an answer, the same is a second one.
    await userEvent.click(screen.getByRole("button", { name: "Refund…" }));
    const again = within(screen.getByRole("dialog"));
    await userEvent.type(again.getByLabelText(/^Amount/), "1250.5");
    await userEvent.type(again.getByLabelText("Reason"), "torn");
    await userEvent.click(again.getByRole("button", { name: "Ask for the refund" }));
    await waitFor(() => expect(posted(sent, `orders/${ORDER}/refunds`)).toHaveLength(3));
    expect(posted(sent, `orders/${ORDER}/refunds`)[2]?.headers["idempotency-key"]).not.toBe(both[0]?.headers["idempotency-key"]);
  });

  it("the one who asked cannot approve, somebody else can", async () => {
    open(page, on(as("approver"), { refunds: [refund({ requested_by: ME })] }));
    expect(await screen.findByText(/somebody else has to approve/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    cleanup();
    const sent = open(page, on(as("approver"), { refunds: [refund()] }, { "POST refunds/r1/approve": {} }));
    await userEvent.click(await screen.findByRole("button", { name: /^Approve/ }));
    await waitFor(() => expect(posted(sent, "refunds/r1/approve")).toHaveLength(1));
  });

  it("a refund nobody knows the end of is neither done nor failed", async () => {
    open(page, on(as("order_manager"), { refunds: [refund({ status: "processing", allocations: [{ id: "a", amount_minor: "120000", status: "failed", failure_code: "timeout", outcome_unknown_at: "2026-12-21T00:00:00Z" }] })] }));
    expect(await screen.findByText(/has not said whether the money moved/)).toBeTruthy();
    expect(screen.queryByText(/did not go back/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("offers a cancellation until something ships, then a return of what is not held already", async () => {
    open(page, on(as("order_manager")));
    expect(await screen.findByRole("button", { name: "Cancel order…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Return…" })).toBeNull();
    cleanup();
    const back = { id: "b1", status: "requested", method: "ship_back", reason: "too small", resolution: null, rejection_reason: null, requested_by: `customer:${OTHER}`, requested_at: "2026-12-22T00:00:00Z", lines: [{ line_no: 1, quantity: 1, received_qty: 0, restock: null }] };
    const sent = open(page, on(as("order_manager"), { fulfilment_status: "fulfilled", lines: [{ ...line, fulfilled_qty: 2 }], returns: [back] }, { [`POST orders/${ORDER}/returns`]: {} }));
    await userEvent.click(await screen.findByRole("button", { name: "Return…" }));
    expect(screen.queryByRole("button", { name: "Cancel order…" })).toBeNull();
    const d = within(screen.getByRole("dialog"));
    await userEvent.type(d.getByLabelText(/Blue saree/), "2");
    await userEvent.type(d.getByLabelText("Reason"), "too small");
    await userEvent.click(d.getByRole("button", { name: "Open the return" }));
    expect(d.getByText("A whole number, at most 1.")).toBeTruthy();
    await userEvent.clear(d.getByLabelText(/Blue saree/));
    await userEvent.type(d.getByLabelText(/Blue saree/), "1");
    await userEvent.click(d.getByRole("button", { name: "Open the return" }));
    await waitFor(() => expect(posted(sent, `orders/${ORDER}/returns`)[0]?.body).toEqual({ lines: [{ line_no: 1, quantity: 1 }], method: "ship_back", reason: "too small" }));
  });

  it("walks a return from its arrival to the money", async () => {
    const lines = [{ line_no: 1, quantity: 2, received_qty: 0, restock: null as boolean | null }];
    const r = { id: "b1", status: "approved", method: "ship_back", reason: "too small", resolution: null, rejection_reason: null, requested_by: OTHER, requested_at: "2026-12-22T00:00:00Z", lines };
    const move = (status: string, change: object = {}) => () => {
      r.status = status;
      Object.assign(lines[0] ?? {}, change);
      return {};
    };
    const sent = open(page, on(as("order_manager"), { fulfilment_status: "fulfilled", lines: [{ ...line, fulfilled_qty: 2 }], returns: [r] }, {
      "POST returns/b1/receive": move("received", { received_qty: 1 }),
      "POST returns/b1/inspect": move("inspected", { restock: false }),
      "POST returns/b1/settle": (s: { body: unknown }) => ("amount_minor" in (s.body as object) ? new Fail(422, "exceeds_returned", { max_minor: "125000" }) : move("closed")()),
    }));
    await userEvent.click(await screen.findByRole("button", { name: "The goods arrived…" }));
    await userEvent.clear(screen.getByLabelText(/how many arrived/));
    await userEvent.type(screen.getByLabelText(/how many arrived/), "1");
    await userEvent.click(screen.getByRole("button", { name: "Record what arrived" }));
    await userEvent.click(await screen.findByRole("button", { name: "Inspect…" }));
    await userEvent.click(screen.getByRole("button", { name: "Finish the inspection" }));
    expect(screen.getByText("Decide for each.")).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText(/1 × Blue saree/), "no");
    await userEvent.click(screen.getByRole("button", { name: "Finish the inspection" }));
    await userEvent.click(await screen.findByRole("button", { name: "Settle…" }));
    await userEvent.type(screen.getByLabelText(/^Amount/), "1300");
    await userEvent.click(screen.getByRole("button", { name: "Settle the return" }));
    expect(await screen.findByText("At most 1,250.00 BDT can be given back.")).toBeTruthy();
    await userEvent.clear(screen.getByLabelText(/^Amount/));
    expect(screen.queryByRole("option", { name: "Store credit" })).toBeNull(); // a guest has no wallet
    await userEvent.click(screen.getByRole("button", { name: "Settle the return" }));
    await screen.findByText(/not fit to sell/);
    expect(["receive", "inspect", "settle"].map((s) => posted(sent, `returns/b1/${s}`).at(-1)?.body)).toEqual([{ lines: [{ line_no: 1, quantity: 1 }] }, { lines: [{ line_no: 1, restock: false }] }, { resolution: "refund" }]);
  });

  it("shows who ordered only when asked, and only to whom may see it", async () => {
    const sent = open(page, on(as("support_agent"), {}, { [`GET orders/${ORDER}/contact`]: { erased: false, contact: { email: "nadia@example.com", name: "Nadia" } } }));
    const show = await screen.findByRole("button", { name: "Show" });
    expect(sent.some((s) => s.path.endsWith("/contact"))).toBe(false);
    await userEvent.click(show);
    expect(await screen.findByText(/nadia@example\.com/)).toBeTruthy();
    cleanup();
    open(page, on(as("viewer")));
    await screen.findByRole("heading", { name: "Order TG-1001" });
    expect(screen.queryByRole("heading", { name: "Who ordered" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Refund…|Cancel order…/ })).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------ support

const T = "00000000-0000-7000-8000-0000000000d1";
const message = { id: "m1", direction: "inbound", author_id: null, drafted_by: null, body: "Where is it?", redactions: 0, attachments: [], superseded: false, sender_verified: null, auto_submitted: false, delivery: null, created_at: "2026-12-20T00:00:00Z" };
const ticket = (o: object = {}) => ({
  id: T, number: "12", merchant_id: M, channel: "web_form", status: "open", priority: "normal", subject: "My parcel", customer_id: null, has_email: true, assignee_user_id: ME, team: null, tags: [], language: null,
  merged_into_id: null, follow_up_of_id: null, created_at: "2026-12-20T00:00:00Z", updated_at: "2026-12-20T00:00:00Z", version: "7",
  merged_ticket_ids: [], follow_up_ids: [], messages: [message], truncated: false, links: [], sla_clocks: [], actions: [], csat: null, timeline: [], ...o,
});
const settings = {
  business_hours: [{ id: "h", name: "Shop hours", timezone: "Asia/Dhaka", week: [[600, 1140]], holidays: [] }],
  sla_policies: [{ id: "p", name: "Promise", active: true, targets: [{ priority: "high", channel: "phone", first_response_minutes: 60, next_response_minutes: 90, resolution_minutes: 2880 }] }],
  routing_rules: [], teams: [], macros: [{ id: "k1", merchant_id: M, name: "Greeting", body_template: "Hello", actions: [{ type: "set_status", status: "pending" }], active: true }], mailboxes: [],
};
const at = `/m/${M}/tickets/${T}`;
const desk = (o: object = {}, more: Record<string, Answer> = {}, who: object = as("support_agent")): Record<string, Answer> => ({
  ...base(), "GET me": who, [`GET tickets/${T}`]: ticket(o), "GET support/settings": settings, [`GET tickets/${T}/evidence`]: { steps: [], truncated: false, customer_orders: [] }, ...more,
});
const linked = { links: [{ ticket_id: T, kind: "order", ref_id: ORDER }] };
const evidence = (step: object) => ({ [`GET tickets/${T}/evidence`]: { steps: [{ step: "order", source: "orders", ref_id: ORDER, read_at: "2026-12-20T00:00:00Z", ...step }], truncated: false, customer_orders: [] } });

describe("tickets", () => {
  it("what is typed is an address, a ticket or an order", () => {
    expect([" a@b.co ", "#12", "12", "tg-1001", "??"].map(findBy)).toEqual([{ email: "a@b.co" }, { number: "12" }, { number: "12" }, { order_number: "TG-1001" }, undefined]);
  });

  it("an email address that is looked for stays out of every address", async () => {
    const list = `/m/${M}/tickets`;
    const sent = open(list, { ...desk(), [`GET merchants/${M}/tickets`]: { items: [ticket()], next: null }, [`POST merchants/${M}/tickets/search`]: { items: [ticket()] } });
    await screen.findByRole("table");
    expect(sent.find((s) => s.path.startsWith(`merchants/${M}/tickets`))?.path).toContain("status=unfinished");
    await userEvent.type(screen.getByLabelText(/email address/), "nadia@example.com{Enter}");
    await waitFor(() => expect(posted(sent, `merchants/${M}/tickets/search`)[0]?.body).toEqual({ email: "nadia@example.com" }));
    expect(sent.some((s) => s.path.includes("nadia"))).toBe(false);
  });

  it("sends a reply once, and a note never with a status", async () => {
    let lost = true;
    const sent = open(at, desk({}, { [`POST tickets/${T}/messages`]: () => (lost ? ((lost = false), new Fail(503, "busy")) : {}) }));
    await userEvent.type(await screen.findByLabelText("Your reply"), "It ships today.");
    await userEvent.selectOptions(screen.getByLabelText("And then"), "pending");
    await userEvent.click(screen.getByRole("button", { name: "Send the reply" }));
    await screen.findByText("busy");
    await userEvent.click(screen.getByRole("button", { name: "Send the reply" }));
    await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Your reply").value).toBe(""));
    const two = posted(sent, `tickets/${T}/messages`);
    expect(two.map((s) => s.body)).toEqual(Array(2).fill({ kind: "reply", body: "It ships today.", status: "pending" }));
    expect(two[0]?.headers["idempotency-key"]).toBe(two[1]?.headers["idempotency-key"]);
    await userEvent.selectOptions(screen.getByLabelText("And then"), "solved");
    await userEvent.click(screen.getByLabelText("Note for us"));
    await userEvent.type(screen.getByLabelText("Your note"), "Called them.");
    await userEvent.click(screen.getByRole("button", { name: "Add the note" }));
    await waitFor(() => expect(posted(sent, `tickets/${T}/messages`)[2]?.body).toEqual({ kind: "note", body: "Called them." }));
  });

  it("says that a draft came from a model until nothing of it is left", async () => {
    const answer = { id: "x", drafted_by: "ai:x", status: "completed", missing_evidence: [], older_messages_left_out: false, result: { body: { text: "Dear Nadia" }, check_before_sending: [{ text: "The date" }], citations: [] } };
    const sent = open(at, desk({}, { [`POST tickets/${T}/assist`]: answer, [`POST tickets/${T}/messages`]: {} }));
    await userEvent.click(await screen.findByRole("button", { name: "Draft a reply" }));
    await userEvent.click(await screen.findByRole("button", { name: "Use this draft" }));
    expect(screen.getByText(/drafted by AI/)).toBeTruthy();
    await userEvent.clear(screen.getByLabelText("Your reply"));
    expect(screen.queryByText(/drafted by AI/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Use this draft" }));
    await userEvent.type(screen.getByLabelText("Your reply"), ", hello");
    await userEvent.click(screen.getByRole("button", { name: "Send the reply" }));
    await waitFor(() => expect(posted(sent, `tickets/${T}/messages`)[0]?.body).toEqual({ kind: "reply", body: "Dear Nadia, hello", drafted_by: "ai:x" }));
  });

  it("works without AI, and says so once", async () => {
    open(at, desk({}, { [`POST tickets/${T}/assist`]: new Fail(503, "assist_not_connected") }));
    await userEvent.click(await screen.findByRole("button", { name: "Summarise" }));
    expect(await screen.findByText(/has no AI/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Draft a reply" })).toBeNull();
    expect(screen.getByLabelText("Your reply")).toBeTruthy();
  });

  it("a part that could not be read is not shown as nothing, nor acted on", async () => {
    open(at, desk(linked, evidence({ status: "unavailable", data: null })));
    expect(await screen.findByText("The order: could not be read just now.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Refund…" })).toBeNull();
  });

  it("asks orders for a refund with a reason code; an agent may ask for a cancellation too", async () => {
    const seen = evidence({ status: "ok", data: { ...row, lines: [line], tenders: order().tenders, refunds: [], returns: [] } });
    const sent = open(at, desk(linked, { ...seen, [`POST tickets/${T}/actions`]: {} }));
    await userEvent.click(await screen.findByRole("button", { name: "Refund…" }));
    expect(screen.getByRole("button", { name: "Cancel…" })).toBeTruthy();
    const d = within(screen.getByRole("dialog"));
    await userEvent.type(d.getByLabelText(/^Amount/), "10");
    await userEvent.selectOptions(d.getByLabelText("Reason"), "arrived_damaged");
    await userEvent.click(d.getByRole("button", { name: "Ask for the refund" }));
    await waitFor(() => expect(posted(sent, `tickets/${T}/actions`)[0]?.body).toEqual({ kind: "refund", order_id: ORDER, currency: "BDT", amount_minor: "1000", goodwill: false, reason_code: "arrived_damaged" }));
  });

  it("a form that is being filled in stays while the ticket is read again", async () => {
    let more = false;
    let answer: (() => void) | undefined;
    const seen = { steps: [{ step: "order", source: "orders", ref_id: ORDER, read_at: "2026-12-20T00:00:00Z", status: "ok", data: { ...row, lines: [line], tenders: order().tenders } }], truncated: false, customer_orders: [] };
    open(at, desk({}, {
      [`GET tickets/${T}`]: () => ticket({ ...linked, actions: more ? [{ id: "a", kind: "refund", goodwill: false, order_id: ORDER, requested_by: OTHER, status: "processing", reason_code: null, requested_at: "2026-12-20T00:00:00Z" }] : [] }),
      [`GET tickets/${T}/evidence`]: () => (more ? new Promise((done) => (answer = () => done(seen))) : seen),
      [`GET tickets/${T}/requester`]: { email: null },
    }));
    await userEvent.click(await screen.findByRole("button", { name: "Refund…" }));
    await userEvent.type(within(screen.getByRole("dialog")).getByLabelText(/^Amount/), "12");
    more = true;
    await userEvent.click(screen.getByRole("button", { name: "Show their address" })); // any action reads everything again
    await waitFor(() => expect(answer).toBeDefined());
    expect(within(screen.getByRole("dialog")).getByLabelText<HTMLInputElement>(/^Amount/).value).toBe("12");
    answer?.();
  });

  it("nothing written or looked up on one ticket is there on the next", async () => {
    const next = "00000000-0000-7000-8000-0000000000d2";
    const there: Record<string, Answer> = { [`GET tickets/${next}`]: { ...ticket({ number: "13", subject: "Later", follow_up_of_id: T }), id: next }, [`GET tickets/${next}/evidence`]: { steps: [], truncated: false, customer_orders: [] } };
    open(at, desk({ follow_up_ids: [next] }, { ...there, [`GET tickets/${T}/requester`]: { email: "nadia@example.com" } }));
    await userEvent.click(await screen.findByRole("link", { name: "the later ticket" }));
    await userEvent.click(await screen.findByRole("link", { name: "an earlier ticket" })); // both are in the cache now
    await userEvent.type(await screen.findByLabelText("Your reply"), "Dear Nadia");
    await userEvent.click(screen.getByRole("button", { name: "Show their address" }));
    await screen.findByText("nadia@example.com");
    await userEvent.click(screen.getByRole("link", { name: "the later ticket" }));
    await screen.findByRole("heading", { name: "Later" });
    expect(screen.getByLabelText<HTMLTextAreaElement>("Your reply").value).toBe("");
    expect(screen.queryByText("nadia@example.com")).toBeNull();
  });

  it("changes carry the version that was on screen, and only what changed; a conflict is said and loses nothing", async () => {
    let theirs = false;
    const sent = open(at, desk({}, { [`GET tickets/${T}`]: () => ticket(theirs ? { tags: ["vip", "wedding"], version: "8", status: "pending" } : { tags: ["vip"] }), [`PATCH tickets/${T}`]: () => ((theirs = true), new Fail(409, "version_conflict")) }));
    await userEvent.selectOptions(await screen.findByLabelText("Priority"), "urgent");
    await userEvent.clear(screen.getByLabelText("Tags"));
    await userEvent.type(screen.getByLabelText("Tags"), "late, vip");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(posted(sent, `tickets/${T}`)[0]?.body).toEqual({ version: "7", priority: "urgent", add_tags: ["late"] }));
    await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>("Status").value).toBe("pending"));
    expect(screen.getByRole("alert").textContent).toMatch(/Somebody changed this/);
    expect(screen.getByLabelText<HTMLSelectElement>("Priority").value).toBe("urgent");
    expect(screen.getByLabelText<HTMLInputElement>("Tags").value).toBe("late, vip");
    await userEvent.click(screen.getByRole("button", { name: "Save" })); // the tag somebody else set is left alone
    await waitFor(() => expect(posted(sent, `tickets/${T}`)[1]?.body).toEqual({ version: "8", priority: "urgent", add_tags: ["late"] }));
  });

  it("somebody else's ticket is passed on by them or a lead", async () => {
    open(at, desk({ assignee_user_id: OTHER }));
    expect(await screen.findByText(/They or a support lead/)).toBeTruthy();
    expect(screen.queryByLabelText("Assigned to")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Merge" })).toBeNull();
    cleanup();
    const sent = open(at, desk({ assignee_user_id: OTHER }, { [`POST merchants/${M}/tickets/search`]: { items: [{ ...ticket(), id: "t2", number: "9", subject: "Earlier one" }] }, [`POST tickets/${T}/merge`]: {} }, as("support_lead")));
    expect(await screen.findByLabelText("Assigned to")).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Into ticket number"), "#9");
    await userEvent.click(screen.getByRole("button", { name: "Merge…" }));
    expect(await screen.findByText(/Earlier one/)).toBeTruthy();
    expect(posted(sent, `tickets/${T}/merge`)).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Merge for good" }));
    await waitFor(() => expect(posted(sent, `tickets/${T}/merge`)[0]?.body).toEqual({ into: "t2", version: "7" }));
  });

  it("opening hours are said in days and hours", () => {
    expect(([[600, 1140], [6 * 1440 + 1320, 7 * 1440], [4 * 1440 + 1320, 5 * 1440 + 120], [0, 10080]] as [number, number][]).map(openFrom)).toEqual(["Mon 10:00–19:00", "Sun 22:00–24:00", "Fri 22:00–Sat 02:00", "Mon 00:00–Sun 24:00"]);
  });

  it("a macro kept by an edit does what it did", async () => {
    const rich = { ...settings, macros: [{ ...settings.macros[0], actions: [{ type: "add_tag", tag: "hi" }, { type: "set_status", status: "pending" }] }] };
    const sent = open(`/m/${M}/tickets/setup`, desk({}, { "GET support/settings": rich, "PUT support/macros/k1": {} }, as("support_lead")));
    expect(await screen.findByText(/Mon 10:00–19:00/)).toBeTruthy();
    expect(screen.getByRole("row", { name: "High Phone 1 h 90 min 48 h" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /^Edit…/ }));
    await userEvent.type(screen.getByLabelText("Text"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(posted(sent, "support/macros/k1")[0]?.body).toEqual({ merchant_id: M, name: "Greeting", body_template: "Hello!", actions: [{ type: "add_tag", tag: "hi" }, { type: "set_status", status: "pending" }], active: true }));
  });
});
