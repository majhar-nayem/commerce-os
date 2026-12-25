import { describe, expect, it } from "vitest";
import { CARD_MARK, holdsCardNumber, luhn, mask, redact, SECRET_MARK } from "../../src/redactor.js";
import { clean } from "../../src/tickets.js";

// Published test numbers of the card brands; none belongs to anybody.
const VISA = "4111111111111111";
const CARDS = [VISA, "4242424242424242", "4222222222222", "5555555555554444", "2223003122003222", "378282246310005", "6011111111111117", "3530111333300000", "30569309025904", "6200000000000005"];
const text = (s: string) => redact(s).text;

describe("card numbers", () => {
  it.each(CARDS)("removes %s, plain, spaced and dashed", (n) => {
    expect(luhn(n)).toBe(true);
    for (const written of [n, n.replace(/(.{4})/g, "$1 ").trim(), n.replace(/(.{4})/g, "$1-").replace(/-$/, ""), [...n].join(" "), [...n].join(".")]) {
      expect(redact(`my card ${written} was charged twice`)).toEqual({ text: `my card ${CARD_MARK} was charged twice`, count: 1 });
    }
  });

  it("finds one split over lines, quoted lines and invisible characters", () => {
    for (const s of ["4111 1111\n1111 1111", "> 4111 1111\n> 1111 1111", "4111\u200b1111\u200b1111\u200b1111", "4111\u00a01111\u00a01111\u00a01111", "4111\u20131111\u20131111\u20131111", "4111/1111/1111/1111"]) {
      expect(holdsCardNumber(s), JSON.stringify(s)).toBe(true);
      expect(text(s).replaceAll(CARD_MARK, "")).not.toMatch(/\d{4}/);
    }
  });

  it("finds one with much or odd punctuation between its digits", () => {
    const quoted = `\n${"> ".repeat(12)}`;
    for (const gap of [" · ", " = ", "#", "~", " - - ", "\u2022", "\uff0d", "\uff0e", "\u3002", "{", "`", quoted, " ".repeat(60)]) {
      expect(text(["4111", "1111", "1111", "1111"].join(gap)), JSON.stringify(gap)).toBe(CARD_MARK);
    }
  });

  it("is not misled by its own mark into seeing more", () => {
    const once = text(`${VISA} and room 41`);
    expect(once).toBe(`${CARD_MARK} and room 41`);
    expect(text(once)).toBe(once);
  });

  it("loses control characters before it is searched, not after", () => {
    expect(clean("4111\u00001111\u00011111\u009f1111", 100)).toMatchObject({ text: CARD_MARK });
  });

  it("reads digits of any script", () => {
    const bengali = [...VISA].map((d) => String.fromCodePoint(0x09e6 + Number(d))).join("");
    const wide = [...VISA].map((d) => String.fromCodePoint(0xff10 + Number(d))).join("");
    const bold = [...VISA].map((d) => String.fromCodePoint(0x1d7ce + Number(d))).join("");
    expect([text(bengali), text(wide), text(bold)]).toEqual([CARD_MARK, CARD_MARK, CARD_MARK]);
  });

  it("finds one next to its expiry, its code or other digits", () => {
    for (const s of [`${VISA} 12/27`, `${VISA} 1227 123`, `order 1042 ${VISA}`, `12/27 ${VISA}`, `${VISA}${CARDS[3]}`]) {
      expect(text(s), s).not.toContain("1111");
    }
  });

  it("finds one told in pieces when the text speaks of a card", () => {
    expect(text("the first eight digits of my card are 41111111 and the last eight 11111111")).not.toMatch(/\d{8}/);
    expect(text("shelf 41111111 then 11111111")).toContain("41111111");
  });

  it("leaves ordinary numbers alone", () => {
    for (const s of ["order 100234 from 2026-12-25 14:30", "call +880 1711 000000", "tracking 1Z999AA10123456784", "4111111111111112", "id 0190f3a2-0000-7000-8000-00000000000a", "BDT 1,250.00 and 3,400.50", "4 items, 11 boxes, 111 bags"]) {
      expect(redact(s), s).toEqual({ text: s, count: 0 });
    }
  });

  it("changes nothing the second time, and leaves nothing behind", () => {
    const once = redact(CARDS.map((c, i) => `${i}) ${c}`).join("\n"));
    expect(redact(once.text)).toEqual({ text: once.text, count: 0 });
    expect(holdsCardNumber(once.text)).toBe(false);
  });

  it("cuts only after redaction, so half a number never stays", () => {
    const r = clean(`${"x".repeat(49_990)}${VISA}${"y".repeat(100)}`, 50_000);
    expect(r.text.length).toBeLessThanOrEqual(50_000);
    expect(r.text).not.toContain("4111");
  });
});

describe("secrets", () => {
  it.each([
    ["cvv: 123", `cvv: ${SECRET_MARK}`],
    ["the CVC is 1234", `the CVC is ${SECRET_MARK}`],
    ["security code 987", `security code ${SECRET_MARK}`],
    ["OTP: 482913", `OTP: ${SECRET_MARK}`],
    ["my PIN 4821", `my PIN ${SECRET_MARK}`],
    ["PIN: 482113", `PIN: ${SECRET_MARK}`],
    ["OTP 482113", `OTP ${SECRET_MARK}`],
    ["passcode is 482113", `passcode is ${SECRET_MARK}`],
    ["password - hunter2!", `password - ${SECRET_MARK}`],
    ["password: hunter22", `password: ${SECRET_MARK}`],
    ["my password is hunter22!", `my password is ${SECRET_MARK}`],
    ["Authorization: Bearer abcdefghijklmnop1234", `Authorization: Bearer ${SECRET_MARK}`],
    [`key ${["sk", "live", "abcdefgh12345678"].join("_")}`, `key ${SECRET_MARK}`],
    [`${"AKIA"}ABCDEFGHIJKLMNOP`, SECRET_MARK],
    ["-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----", SECRET_MARK],
    [";4111111111111111=27121010000000000000?", CARD_MARK],
  ])("%s", (from, to) => {
    expect(text(from)).toBe(to);
    expect(text(to)).toBe(to);
  });

  it("leaves what only sounds like one", () => {
    for (const s of ["PIN - 560001, Bangalore", "PIN 560001", "my password is wrong", "password - forgotten", "the pin is wrong", "the pin code of my area is 1207", "I forgot my password", "what is a cvv?"]) {
      expect(redact(s), s).toEqual({ text: s, count: 0 });
    }
  });
});

describe("mask", () => {
  it("hides addresses and phone numbers and keeps the story", () => {
    expect(mask("I am alice@example.test, +880 1711-000000 or 01711000000. Order 100234 of 2026-12-25.")).toBe("I am [email], [phone] or [phone]. Order 100234 of 2026-12-25.");
  });
});

describe("hostile text", () => {
  // Quadratic patterns would take minutes here; the bound is generous so a busy machine does not fail it.
  it.each([
    ["digits and spaces", "1 "],
    ["one long number", "4"],
    ["open private keys", "-----BEGIN PRIVATE KEY-----"],
    ["labels", "password "],
    ["token starts", "eyJ"],
    ["at signs", "a@"],
    ["card talk", "card 41 "],
    ["spaces", " "],
    ["digits far apart", `4${" ".repeat(70)}`],
    ["digits and marks", "4 - - - - "],
    ["marks", "4-.-.-.-"],
    ["codes", "pin is is "],
  ])("%s stay fast", (_, unit) => {
    const s = unit.repeat(Math.ceil(200_000 / unit.length));
    const started = performance.now();
    redact(s);
    mask(s.slice(0, 50_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
