import { describe, expect, it } from "vitest";
import { Breaker } from "../../src/clients/http.js";
import { htmlToText, SandboxInbound, signSandboxMail } from "../../src/mail/inbound.js";
import { holdsCardNumber } from "../../src/redactor.js";
import { matches } from "../../src/routing.js";
import { render } from "../../src/settings.js";

const SECRET = "sandbox-mail-secret-for-unit-tests-0001";
const NOW = 1_800_000_000_000;
const inbound = new SandboxInbound(SECRET, () => NOW);
const mail = { to: ["shop-abcdefghjk@support.example.test"], from: "alice@example.test", message_id: "<m1@example.test>", text: "hello" };

function send(body: unknown, over: { ts?: number; secret?: string } = {}) {
  const raw = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const ts = String(over.ts ?? NOW / 1000);
  return inbound.receive({ "x-sandbox-timestamp": ts, "x-sandbox-signature": signSandboxMail(over.secret ?? SECRET, ts, raw) }, raw);
}

describe("the sandbox adapter", () => {
  it("reads a signed email", () => {
    const r = send({ ...mail, in_reply_to: "<x@support.example.test>", references: ["<y@z>"], dmarc: "pass", auto_submitted: "auto-replied" });
    expect(r).toMatchObject({ kind: "email", email: { messageID: "m1@example.test", repliesTo: ["x@support.example.test", "y@z"], senderVerified: true, autoSubmitted: true, text: "hello" } });
  });

  it("refuses a wrong, old, future or missing signature", () => {
    const refused = { kind: "refused", status: 401 };
    expect(send(mail, { secret: "another-secret-another-secret-0001" })).toMatchObject(refused);
    expect(send(mail, { ts: NOW / 1000 - 301 })).toMatchObject(refused);
    expect(send(mail, { ts: NOW / 1000 + 301 })).toMatchObject(refused);
    expect(inbound.receive({}, Buffer.from("{}"))).toMatchObject(refused);
    const raw = Buffer.from(JSON.stringify(mail));
    const headers = { "x-sandbox-timestamp": String(NOW / 1000), "x-sandbox-signature": signSandboxMail(SECRET, String(NOW / 1000), raw) };
    expect(inbound.receive(headers, Buffer.from(JSON.stringify({ ...mail, from: "eve@example.test" })))).toMatchObject(refused);
    expect(new SandboxInbound(undefined, () => NOW).receive(headers, raw)).toMatchObject(refused);
  });

  it("refuses what is signed but no email", () => {
    for (const bad of ["not json", {}, { ...mail, to: [] }, { ...mail, from: "Alice <alice@example.test>" }, { ...mail, message_id: "" }]) {
      expect(send(bad)).toMatchObject({ kind: "refused", status: 422 });
    }
  });
});

describe("HTML bodies", () => {
  it("keeps the words and drops the markup", () => {
    expect(htmlToText("<style>p{}</style><p>Hello <b>there</b></p><p>1 &lt; 2 &amp; 3</p><script>alert(1)</script><!-- 4111 -->bye")).toBe("Hello there\n1 < 2 & 3\nbye");
    expect(htmlToText("a < b")).toBe("a < b");
    expect(htmlToText("<p")).toBe("");
  });

  it("shows the redactor the digits a reader sees", () => {
    for (const html of ["4111<b>1111</b>1111<i>1111</i>", "&#52;111111111111111", "4111&zwnj;1111&shy;11111111", "<td>4111</td><td>1111</td><td>1111</td><td>1111</td>", "4111<!-- x -->111111111111"]) {
      expect(holdsCardNumber(htmlToText(html)), html).toBe(true);
    }
  });
});

describe("routing conditions", () => {
  const t = { channel: "email", tags: ["vip"], language: "en-GB", priority: "high" } as const;
  const on = (c: Record<string, unknown>) => matches(c, { ...t, tags: [...t.tags] });
  it("need every condition, and one value of each", () => {
    expect(on({})).toBe(true);
    expect(on({ channel: ["chat", "email"], tags: ["vip", "b2b"], language: ["en"], priority: ["high"] })).toBe(true);
    expect(on({ channel: ["email"], tags: ["b2b"] })).toBe(false);
    expect(on({ language: ["bn"] })).toBe(false);
  });
  it("never match on a condition they cannot read", () => {
    expect(on({ customer_group: ["vip"] })).toBe(false);
    expect(on({ channel: "email" })).toBe(false);
  });
});

it("a macro shows the variable it could not fill", () => {
  expect(render("#{{ticket.number}} for {{ order.number }}", { "ticket.number": "7" })).toBe("#7 for {{ order.number }}");
});

it("the breaker opens after its threshold and lets one call try again", () => {
  let now = 0;
  const b = new Breaker(2, 100, () => now);
  b.failure();
  expect(b.allow()).toBe(true);
  b.failure();
  expect(b.allow()).toBe(false);
  now = 100;
  expect([b.allow(), b.allow()]).toEqual([true, false]);
  b.success();
  expect([b.allow(), b.allow()]).toEqual([true, true]);
});
