// Inbound email as support understands it, and the port a mail provider's adapter implements. An adapter
// proves that the provider sent the request and turns it into an `Email`; what happens to it is
// src/mail/intake.ts. The only adapter is the sandbox's, for synthetic mail.
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export interface Email {
  /** Every address it was delivered to (envelope recipients). */
  to: string[];
  from: string;
  subject: string;
  text: string;
  /** Without angle brackets. */
  messageID: string;
  /** In-Reply-To and References, without angle brackets. */
  repliesTo: string[];
  /** RFC 3834: an out-of-office or another automatic message. */
  autoSubmitted: boolean;
  /** The provider authenticated the sender's domain (DMARC pass). Without it, From is only a claim. */
  senderVerified: boolean;
  /** Attachments are not stored yet [OPEN]: what they were is noted, not their names. */
  attachments: { content_type: string; size: number }[];
}

export type Received = { kind: "email"; email: Email } | { kind: "refused"; status: 401 | 422; code: string };

export interface InboundMail {
  readonly name: string;
  receive(headers: Record<string, string | string[] | undefined>, raw: Buffer): Received;
}

const ADDRESS = z
  .string()
  .max(254)
  .regex(/^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}$/, "must be a bare address");
const MESSAGE_ID = z
  .string()
  .max(998)
  .transform((s) => s.trim().replace(/^<|>$/g, ""));

const Body = z.object({
  to: z.array(ADDRESS).min(1).max(50),
  from: ADDRESS,
  subject: z.string().default(""),
  text: z.string().optional(),
  html: z.string().optional(),
  message_id: MESSAGE_ID.refine((s) => s !== ""),
  in_reply_to: MESSAGE_ID.optional(),
  references: z.array(MESSAGE_ID).max(100).default([]),
  auto_submitted: z.string().max(100).default("no"),
  dmarc: z.string().max(20).default("none"),
  attachments: z
    .array(z.object({ content_type: z.string().max(100).regex(/^[\w.+-]+\/[\w.+-]+$/), size: z.int().min(0) }))
    .max(50)
    .default([]),
});

/** How old a signed request may be; the Message-ID stops a replay inside that time. */
const FRESH_MS = 5 * 60_000;

export const signSandboxMail = (secret: string, timestamp: string, raw: Buffer | string): string => createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex");

/**
 * The sandbox provider: a JSON email with X-Sandbox-Timestamp (seconds) and X-Sandbox-Signature, the
 * hex HMAC-SHA256 of "<timestamp>.<raw body>". Without a secret it refuses everything.
 */
export class SandboxInbound implements InboundMail {
  readonly name = "sandbox";

  constructor(
    private readonly secret: string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  receive(headers: Record<string, string | string[] | undefined>, raw: Buffer): Received {
    const ts = String(headers["x-sandbox-timestamp"] ?? "");
    const signature = String(headers["x-sandbox-signature"] ?? "");
    if (this.secret === undefined || !/^[0-9]{1,12}$/.test(ts) || !/^[0-9a-f]{64}$/.test(signature)) {
      return { kind: "refused", status: 401, code: "invalid_signature" };
    }
    const want = Buffer.from(signSandboxMail(this.secret, ts, raw), "hex");
    if (!timingSafeEqual(want, Buffer.from(signature, "hex")) || Math.abs(this.now() - Number(ts) * 1000) > FRESH_MS) {
      return { kind: "refused", status: 401, code: "invalid_signature" };
    }
    let json: unknown;
    try {
      json = JSON.parse(raw.toString("utf8"));
    } catch {
      return { kind: "refused", status: 422, code: "invalid_email" };
    }
    const r = Body.safeParse(json);
    if (!r.success) {
      return { kind: "refused", status: 422, code: "invalid_email" };
    }
    const b = r.data;
    return {
      kind: "email",
      email: {
        to: b.to,
        from: b.from,
        subject: b.subject,
        text: b.text !== undefined && b.text.trim() !== "" ? b.text : htmlToText(b.html ?? ""),
        messageID: b.message_id,
        repliesTo: [...(b.in_reply_to === undefined ? [] : [b.in_reply_to]), ...b.references].filter((s) => s !== ""),
        autoSubmitted: b.auto_submitted.trim().toLowerCase() !== "no",
        senderVerified: b.dmarc.toLowerCase() === "pass",
        attachments: b.attachments,
      },
    };
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", zwnj: "", zwj: "", lrm: "", rlm: "", shy: "", dash: "-", minus: "-", period: ".", comma: ",", colon: ":", sol: "/", ndash: "-", mdash: "-", hellip: "..." };
/** Elements whose content no reader sees. */
const HIDDEN = new Set(["script", "style", "title"]);
const BREAKS = new Set(["br", "p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "blockquote"]);

/**
 * The text of an HTML body, for storing. Not a renderer: markup is dropped, so whatever was in it can never
 * run, and entities are decoded so the redactor sees the digits a reader would.
 */
export function htmlToText(html: string): string {
  const parts: string[] = [];
  let hidden = "";
  for (let i = 0; i < html.length; ) {
    const lt = html.indexOf("<", i);
    const textEnd = lt < 0 ? html.length : lt;
    if (textEnd > i) {
      if (hidden === "") {
        parts.push(html.slice(i, textEnd));
      }
      i = textEnd;
      continue;
    }
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const tag = /^<([/!?]?)([a-zA-Z][a-zA-Z0-9]{0,20})?/.exec(html.slice(i, i + 24));
    const name = (tag?.[2] ?? "").toLowerCase();
    if (name === "") {
      if (hidden === "") {
        parts.push("<"); // "a < b" is text
      }
      i += 1;
      continue;
    }
    const end = html.indexOf(">", i);
    i = end < 0 ? html.length : end + 1;
    if (hidden !== "") {
      hidden = tag?.[1] === "/" && name === hidden ? "" : hidden;
    } else if (tag?.[1] === "" && HIDDEN.has(name)) {
      hidden = name;
    } else if (BREAKS.has(name)) {
      parts.push("\n");
    } else if (name === "td" || name === "th") {
      parts.push(" ");
    }
  }
  return parts
    .join("")
    // As browsers do, a number needs no semicolon, and neither does nbsp. A name not listed is a space: left as
    // letters, it would hide that the digits around it belong together.
    .replace(/&(?:(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|nbsp);?|([a-zA-Z][a-zA-Z0-9]{1,30});)/g, (_, plain: string | undefined, named: string | undefined) => {
      const e = plain ?? (named as string);
      if (e[0] !== "#") {
        return ENTITIES[e.toLowerCase()] ?? " ";
      }
      const n = /^#[xX]/.test(e) ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
    })
    .replace(/[ \t\r]+/g, " ")
    .replace(/ ?\n[ \n]*/g, "\n")
    .trim();
}
