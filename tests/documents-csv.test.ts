import { describe, expect, it } from "vitest";
import { CSV_BOM, toCsv } from "../src/lib/client";
import { documentExpiryStatus, DOCUMENT_TYPES } from "../src/lib/documents";

describe("toCsv", () => {
  it("uses the union of keys in first-seen order", () => {
    const csv = toCsv([{ code: "E1", name: "Asha" }, { code: "E2", dept: "Stores" }]);
    expect(csv.split("\r\n")).toEqual([
      '"code","name","dept"',
      '"E1","Asha",""',
      '"E2","","Stores"',
    ]);
  });

  it("keeps rupee and Devanagari text intact and escapes quotes", () => {
    const csv = toCsv([{ "नाम": "आशा \"राव\"", amount: "₹1,200" }]);
    expect(csv).toBe('"नाम","amount"\r\n"आशा ""राव""","₹1,200"');
  });

  it("neutralises formula-looking cells, including headers", () => {
    const csv = toCsv([{ "=cmd": "=HYPERLINK(\"x\")", b: "+1", c: "@SUM(A1)", d: "-2" }]);
    expect(csv.split("\r\n")[0]).toBe(`"'=cmd","b","c","d"`);
    expect(csv.split("\r\n")[1]).toBe(`"'=HYPERLINK(""x"")","'+1","'@SUM(A1)","'-2"`);
  });

  it("exports a UTF-8 byte-order mark for Excel", () => {
    expect(CSV_BOM).toBe("\uFEFF");
  });
});

describe("documentExpiryStatus", () => {
  const today = new Date(Date.UTC(2026, 11, 23));
  const day = (offset: number) => new Date(today.getTime() + offset * 86_400_000);

  it("classifies expired, expiring within 30 days and later documents", () => {
    expect(documentExpiryStatus(null, today)).toBeNull();
    expect(documentExpiryStatus(day(-1), today)).toBe("EXPIRED");
    expect(documentExpiryStatus(day(0), today)).toBe("EXPIRING");
    expect(documentExpiryStatus(day(30), today)).toBe("EXPIRING");
    expect(documentExpiryStatus(day(31), today)).toBeNull();
  });

  it("lists every DocumentType", () => {
    expect(DOCUMENT_TYPES).toEqual(["OFFER_LETTER", "APPOINTMENT_LETTER", "ID_PROOF", "CERTIFICATE", "CONTRACT", "OTHER"]);
  });
});
