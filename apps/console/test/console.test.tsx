import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { base, EXC, exception, Fail, M, me, ME, open, ORDER, OTHER, RUN, type Sent, TXN } from "./fake.js";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.scrollTo = () => undefined;
  // jsdom has the dialog element, not its methods.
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
const page = `/m/${M}/exceptions/${EXC}`;
const detail = (e: object, resolutions: object[] = []) => ({ exception: exception(e as Record<string, unknown>), occurrences: [], comments: [], resolutions });

describe("signing in", () => {
  it("offers to, and comes back to the page that was asked for", async () => {
    open(page, { "GET me": new Fail(401, "signed_out") });
    const link = await screen.findByRole("link", { name: "Sign in" });
    expect(link.getAttribute("href")).toBe(`/auth/sign-in?return_to=${encodeURIComponent(page)}`);
  });

  it("asks which workspace when there are several, and sends the choice from then on", async () => {
    const sent = open("/", { ...base(), "GET me": (s: { headers: Record<string, string> }) => (s.headers["x-tenant-slug"] === "two" ? me() : new Fail(401, "tenant_required", { tenants: ["one", "two"] })) });
    await userEvent.click(await screen.findByRole("button", { name: "two" }));
    await screen.findByRole("heading", { name: "Exceptions" });
    expect(sent.at(-1)?.headers["x-tenant-slug"]).toBe("two");
  });

  it("replaces what is on screen when the session ends", async () => {
    let ended = false;
    open(page, { ...base(), "GET me": () => (ended ? new Fail(401, "signed_out") : me()), [`GET exceptions/${EXC}`]: () => (ended ? new Fail(401, "signed_out") : detail({ status: "open" })), [`POST exceptions/${EXC}/start`]: () => new Fail(401, "signed_out") });
    const start = await screen.findByRole("button", { name: "Start work" });
    ended = true;
    await userEvent.click(start);
    await screen.findByRole("link", { name: "Sign in" });
    expect(screen.queryByText("ORD-1")).toBeNull();
  });

  it("asks to sign in when a page's own refresh finds the session over", async () => {
    let ended = false;
    const over = (a: unknown) => () => (ended ? new Fail(401, "signed_out") : a);
    open(`/m/${M}/exceptions`, { ...base(), "GET me": over(me()), "GET exceptions": over({ exceptions: [exception()], next_cursor: null }) });
    await screen.findByRole("table");
    ended = true;
    await userEvent.selectOptions(screen.getByLabelText("Status"), "open");
    await screen.findByRole("link", { name: "Sign in" });
  });
});

describe("the investigation", () => {
  // As services/ai answers it: texts with their template, and a suggestion's parameters one level down.
  const answers = () => ({
    ...base(),
    "GET investigations": { items: [{ id: "i1", status: "completed", created_at: "2026-12-20T00:00:00Z" }] },
    "GET investigations/i1": {
      investigation: {
        id: "i1", status: "completed", model: "m", failure_code: null, created_at: "2026-12-20T00:00:00Z",
        answer: { summary: { text: "150.00 is missing.", template: "{{c1}} is missing." }, hypotheses: [{ cause: "agreed_discount", explanation: { text: "A discount after the order.", template: "A discount after the order." }, confidence: "low" }], citations: [] },
      },
      tool_calls: [{ seq: 1, tool: "get_record", error_code: null }],
      missing_evidence: [],
      suggested_actions: [{ id: "s1", kind: "accept_variance", parameters: { parameters: { record_ids: [ORDER, TXN] }, needs_input: ["reason_code"] }, rationale: "Both name the order.", status: "inert" }],
    },
  });

  it("is shown as written, and fills in a proposal that says where it came from", async () => {
    const sent = open(page, { ...answers(), [`POST exceptions/${EXC}/resolutions`]: {} });
    expect(await screen.findByText("150.00 is missing.")).toBeTruthy();
    expect(screen.getByText("A discount after the order.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Start from this" }));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Decide" }));
    expect((await screen.findByRole<HTMLInputElement>("checkbox", { name: /ch_1/ })).checked).toBe(true);
    await userEvent.selectOptions(screen.getByLabelText("Reason"), "agreed_discount");
    await userEvent.type(screen.getByLabelText("Note"), "150.00 off, agreed by phone");
    await userEvent.click(screen.getByRole("button", { name: "Propose" }));
    await waitFor(() => expect(sent.find((s) => s.method === "POST")?.body).toMatchObject({ suggested_by: "ai:i1", parameters: { record_ids: [ORDER, TXN] } }));
  });

  it("is no longer named once another kind of decision is chosen", async () => {
    const sent = open(page, { ...answers(), [`POST exceptions/${EXC}/resolutions`]: {} });
    await userEvent.click(await screen.findByRole("button", { name: "Start from this" }));
    expect(screen.getByText(/Filled in from the AI investigation/)).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText("What to do"), "expected_later");
    expect(screen.queryByText(/Filled in from the AI investigation/)).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("Reason"), screen.getByLabelText<HTMLSelectElement>("Reason").options[1]?.value ?? "");
    await userEvent.click(screen.getByRole("button", { name: "Propose" }));
    await waitFor(() => expect(sent.some((s) => s.method === "POST")).toBe(true));
    const body = sent.find((s) => s.method === "POST")?.body as { evidence: { kind: string }[] };
    expect(body).not.toHaveProperty("suggested_by");
    expect(body.evidence.map((x) => x.kind)).toEqual(["run", "record"]);
  });

  it("can be started from again, and leaves a note that was being written", async () => {
    open(page, answers());
    await userEvent.type(await screen.findByLabelText(/^Note/), "asked the shop");
    const use = await screen.findByRole("button", { name: "Start from this" });
    await userEvent.click(use);
    await userEvent.selectOptions(screen.getByLabelText("What to do"), "expected_later");
    await userEvent.click(use);
    expect(screen.getByLabelText<HTMLSelectElement>("What to do").value).toBe("accept_variance");
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Note/).value).toBe("asked the shop");
  });

  it("that cannot be read says so", async () => {
    open(page, { ...answers(), "GET investigations/i1": new Fail(403, "no_reading") });
    expect(await screen.findByText("no_reading")).toBeTruthy();
  });
});

describe("a merchant's settings", () => {
  const merchant = (o: object = {}) => ({ id: M, name: "Shop", timezone: "Asia/Dhaka", reporting_currency: "BDT", approval_threshold_minor: "100000", review_variance_threshold_minor: "0", status: "active", version: 1, ...o });

  it("after somebody else's change the form starts from theirs", async () => {
    let theirs = false;
    const sent = open("/settings/merchants", { ...base(), "GET me": me("admin"), "GET merchants": () => ({ merchants: [merchant(theirs ? { version: 2, approval_threshold_minor: "500" } : {})] }), [`PATCH merchants/${M}`]: () => (theirs ? {} : ((theirs = true), new Fail(409, "version_conflict"))) });
    await userEvent.click(await screen.findByRole("button", { name: /^Edit/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(/need an approver/).value).toBe("5.00"));
    expect(screen.getByText(/Somebody changed this/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent.filter((s) => s.method === "PATCH").at(-1)?.body).toMatchObject({ version: 2, approval_threshold_minor: "500" }));
  });

  it("a merchant's own admin changes the rest, not the amount that needs a second person", async () => {
    const own = { ...me("admin"), roles: [{ role: "admin", merchant_id: M }] };
    const sent = open("/settings/merchants", { ...base(), "GET me": own, [`PATCH merchants/${M}`]: {} });
    await userEvent.click(await screen.findByRole("button", { name: /^Edit/ }));
    expect(screen.queryByLabelText(/need an approver/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent.find((s) => s.method === "PATCH")?.body).toEqual({ version: 1, name: "Shop", timezone: "Asia/Dhaka" }));
  });

  it("takes no currency that does not exist, and survives one that is there already", async () => {
    const sent = open("/settings/merchants", { ...base(), "GET me": me("admin"), "GET merchants": { merchants: [merchant({ reporting_currency: "ABC" })] } });
    expect(await screen.findByText(/100000 minor units/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Add a merchant…" }));
    await userEvent.type(screen.getByLabelText("Name"), "Second");
    await userEvent.type(screen.getByLabelText("Currency"), "abc");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByText("This is not a currency code.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Currency"));
    expect(sent.some((s) => s.method === "POST")).toBe(false);
  });
});

describe("an exception", () => {
  it("shows the check that failed, between the two records", async () => {
    open(page, base());
    expect(await screen.findByText("Amounts differ by more than the rule allows")).toBeTruthy();
    expect(screen.getByText("150.00")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "ch_1" })).toBeTruthy();
  });

  it("does not propose until everything needed is there, then sends exactly that, once per content", async () => {
    let first = true;
    const sent = open(page, { ...base(), [`POST exceptions/${EXC}/resolutions`]: () => (first ? ((first = false), new Fail(504, "outcome_unknown")) : {}) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Propose" }));
    expect(screen.getByText("Choose a reason.")).toBeTruthy();
    expect(screen.getByText("Choose the record it belongs with.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getAllByRole("checkbox")[0]);
    expect(sent.some((s) => s.method === "POST")).toBe(false);

    await user.click(await screen.findByRole("checkbox", { name: /ch_1/ }));
    await user.selectOptions(screen.getByLabelText("Reason"), "agreed_discount");
    await user.type(screen.getByLabelText("Note"), "150.00 off, agreed by phone");
    await user.click(screen.getByRole("button", { name: "Propose" }));
    await screen.findByText("outcome_unknown");
    await user.click(screen.getByRole("button", { name: "Propose" }));
    await waitFor(() => expect(sent.filter((s) => s.method === "POST")).toHaveLength(2));

    const [a, b] = sent.filter((s) => s.method === "POST");
    expect(a?.body).toEqual({
      version: 4,
      kind: "accept_variance",
      reason_code: "agreed_discount",
      note: "150.00 off, agreed by phone",
      evidence: [{ kind: "run", id: RUN }, { kind: "record", id: ORDER }],
      parameters: { record_ids: [ORDER, TXN] },
    });
    // The retry is the same request, not a second proposal.
    expect(b?.headers["idempotency-key"]).toBe(a?.headers["idempotency-key"]);
  });

  const waiting = (proposer: string) => detail({ status: "pending_approval", current_resolution_id: "r1" }, [{ id: "r1", kind: "accept_variance", status: "pending_approval", reason_code: "agreed_discount", note: "n", evidence: [], parameters: {}, proposed_by: proposer, suggested_by: null, requires_approval: true, approved_by: null, rejected_by: null, failure_code: null, created_at: "2026-12-20T00:00:00Z", version: 1, transitions: [] }]);

  it("lets an approver approve somebody else's proposal, never their own", async () => {
    const answers = { ...base(), "GET me": me("approver") };
    open(page, { ...answers, [`GET exceptions/${EXC}`]: waiting(OTHER) });
    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
    cleanup();
    open(page, { ...answers, [`GET exceptions/${EXC}`]: waiting(ME) });
    expect(await screen.findByRole("button", { name: "Withdraw…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("says that somebody else proposed first, and gives back what was written", async () => {
    let taken = false;
    open(page, { ...base(), [`GET exceptions/${EXC}`]: () => (taken ? waiting(OTHER) : detail({})), [`POST exceptions/${EXC}/resolutions`]: () => ((taken = true), new Fail(409, "version_conflict")) });
    await userEvent.click(await screen.findByRole("checkbox", { name: /ch_1/ }));
    await userEvent.selectOptions(screen.getByLabelText("Reason"), "agreed_discount");
    await userEvent.type(screen.getByLabelText("Note"), "150.00 off, agreed by phone");
    await userEvent.click(screen.getByRole("button", { name: "Propose" }));
    expect(await screen.findByText(/Your note was not sent/)).toBeTruthy();
    expect(screen.getByText("150.00 off, agreed by phone")).toBeTruthy();
    expect(screen.getByText(/Somebody changed this/)).toBeTruthy();
  });

  it("leaves the keyboard to somebody who is typing when another part of the page changes", async () => {
    let started = false;
    open(page, { ...base(), [`GET exceptions/${EXC}`]: () => detail({ status: started ? "investigating" : "open" }), [`POST exceptions/${EXC}/start`]: async () => (await new Promise((done) => setTimeout(done, 50)), (started = true), {}) });
    await userEvent.click(await screen.findByRole("button", { name: "Start work" }));
    await userEvent.click(screen.getByLabelText("Add a comment"));
    await screen.findByRole("button", { name: "Propose" });
    expect(document.activeElement).toBe(screen.getByLabelText("Add a comment"));
  });

  it("says who refused a proposal and why", async () => {
    const refused = { ...(waiting(OTHER).resolutions[0] as object), status: "rejected", rejected_by: ME, transitions: [{ seq: 1, from_status: "pending_approval", to_status: "rejected", actor: `user:${ME}`, cause: "Reject: No such discount", occurred_at: "2026-12-20T00:00:00Z" }] };
    open(page, { ...base(), [`GET exceptions/${EXC}`]: detail({}, [refused]) });
    expect(await screen.findByText("No such discount")).toBeTruthy();
    expect(screen.getByText("Rejected by")).toBeTruthy();
  });

  it("keeps the keyboard where it was when a button has done its work, and says what happened", async () => {
    let started = false;
    open(page, { ...base(), [`GET exceptions/${EXC}`]: () => detail({ status: started ? "investigating" : "open" }), [`POST exceptions/${EXC}/start`]: () => ((started = true), {}) });
    await userEvent.click(await screen.findByRole("button", { name: "Start work" }));
    await screen.findByRole("button", { name: "Propose" });
    await waitFor(() => expect(document.activeElement?.tagName).toMatch(/^H[12]$/));
    expect(screen.getByText("Now investigating")).toBeTruthy();
  });

  it("assigns when told to, not while choosing", async () => {
    const sent = open(page, { ...base(), [`POST exceptions/${EXC}/assign`]: {} });
    await userEvent.selectOptions(await screen.findByLabelText("Assigned to"), OTHER);
    expect(sent.some((s) => s.method === "POST")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Assign" }));
    await waitFor(() => expect(sent.find((s) => s.method === "POST")?.body).toEqual({ assignee_user_id: OTHER, version: 4 }));
  });

  it("closed by a later run says so, and offers no decision", async () => {
    open(page, { ...base(), [`GET exceptions/${EXC}`]: detail({ status: "resolved", closed_reason: "resolved_by_reconciliation", closed_at: "2026-12-21T00:00:00Z" }) });
    expect(await screen.findByText(/closed by itself/)).toBeTruthy();
    for (const name of ["Propose", "Start work"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.getByRole("button", { name: "Reopen" })).toBeTruthy();
  });

  it("is only read by a viewer", async () => {
    open(page, { ...base(), "GET me": me("viewer") });
    expect(await screen.findByText(/You can read this exception/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Propose" })).toBeNull();
    expect(screen.queryByLabelText("Add a comment")).toBeNull();
  });

  it("says when somebody else was faster, and shows the latest", async () => {
    let version = 1;
    open(page, { ...base(), [`GET exceptions/${EXC}`]: () => detail({ status: version === 1 ? "open" : "investigating", version }), [`POST exceptions/${EXC}/start`]: () => ((version = 2), new Fail(409, "version_conflict")) });
    await userEvent.click(await screen.findByRole("button", { name: "Start work" }));
    expect(await screen.findByText(/Somebody changed this/)).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Propose" })).toBeTruthy();
  });
});

describe("the queue", () => {
  it("keeps its filters in the address and sends them", async () => {
    const sent = open(`/m/${M}/exceptions?status=open`, base());
    await userEvent.selectOptions(await screen.findByLabelText("Problem"), "payout_residual");
    await waitFor(() => expect(sent.at(-1)?.path).toContain("status=open&type=payout_residual"));
  });

  it("moves between rows with the keyboard", async () => {
    open(`/m/${M}/exceptions`, { ...base(), "GET exceptions": { exceptions: [exception(), exception({ id: "e2", type: "payout_residual" })], next_cursor: null } });
    const table = within(await screen.findByRole("table"));
    const [a, b] = table.getAllByRole("link");
    a?.focus();
    await userEvent.keyboard("j");
    expect(document.activeElement).toBe(b);
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(a);
  });
});

describe("the audit log", () => {
  const entry = (o: Record<string, unknown>) => ({ seq: "1", recorded_at: "2026-12-20T00:00:00Z", actor: { type: "user", id: ME }, action: "orders.refund.requested", subject: { type: "refund", id: "r1" }, merchant_id: M, source_service: "orders", client_ip: null, details: {}, hash: "h", ...o });
  it("is narrowed by part, person and merchant, and leads to what an entry is about", async () => {
    const asked: string[] = [];
    open("/settings/audit?service=orders", {
      ...base(),
      "GET me": me("admin"),
      "GET users": { users: [{ id: ME, display_name: "Mina" }] },
      "GET audit": (s: Sent) => {
        asked.push(s.path);
        return {
          entries: [
            entry({ seq: "4", details: { order_id: ORDER } }),
            entry({ seq: "3", actor: { type: "service", id: "orders" }, action: "payments.refund.requested", details: { order_id: ORDER, amount_minor: "100" } }),
            entry({ seq: "2", action: "catalog.product.published", subject: { type: "product", id: "p1" } }),
            entry({ seq: "1", action: "platform.user.invited", subject: { type: "user", id: "u" }, merchant_id: null, details: { order_id: ORDER } }),
          ],
          next_before_seq: null,
        };
      },
    });
    expect((await screen.findByRole("link", { name: /^Order ?of entry 4$/ })).getAttribute("href")).toBe(`/m/${M}/orders/${ORDER}`);
    expect(screen.getByRole("link", { name: /^Product ?of entry 2$/ }).getAttribute("href")).toBe(`/m/${M}/catalog/products/p1`);
    expect(screen.queryByRole("link", { name: /of entry 1$/ })).toBeNull();
    expect(screen.getByText("Orders service")).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText("Person"), "Mina");
    await userEvent.selectOptions(screen.getByLabelText("Merchant"), "Shop");
    await waitFor(() => expect(asked.at(-1)).toContain("merchant_id="));
    const last = new URLSearchParams(asked.at(-1)?.split("?")[1]);
    expect(Object.fromEntries(last)).toEqual({ service: "orders", actor_type: "user", actor_id: ME, merchant_id: M, limit: "50" });
  });
});

describe("an invitation", () => {
  const token = `inv_${"a".repeat(43)}`;
  it("leaves the address bar at once, survives signing in, and is used once", async () => {
    let signedIn = false;
    const answers = { ...base(), "POST invitations/accept": () => (signedIn ? {} : new Fail(401, "signed_out")) };
    open(`/invite#${token}`, answers);
    expect(window.location.hash).toBe("");
    await userEvent.click(await screen.findByRole("button", { name: "Accept the invitation" }));
    expect((await screen.findByRole("link", { name: "Sign in" })).getAttribute("href")).toBe("/auth/sign-in?return_to=%2Finvite");
    cleanup();
    signedIn = true;
    const sent = open("/invite", answers);
    await userEvent.click(await screen.findByRole("button", { name: "Accept the invitation" }));
    await screen.findByRole("heading", { name: "Exceptions" });
    expect(sent.find((s) => s.method === "POST")?.body).toEqual({ token });
    expect(sessionStorage.length).toBe(0);
  });
});
