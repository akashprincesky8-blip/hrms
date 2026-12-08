/**
 * Billing + Tally integration tests: GST math, invoice numbering,
 * amount-in-words, Tally XML envelope/ledger/voucher structure, and the
 * SSRF endpoint guards.
 */
import { describe, expect, it } from "vitest";
import {
  amountInWordsINR,
  computeTotals,
  indianFinancialYear,
  isValidGstin,
  nextInvoiceNumber,
  round2,
  stateCodeFromGstin,
} from "../src/lib/billing";
import {
  envelope,
  isTallyVersion,
  ledgerXml,
  tallyDate,
  tallyReplyHasErrors,
  voucherXml,
  xmlEscape,
} from "../src/lib/tally-xml";
import { assertAllowedTallyEndpoint, isPrivateLanAddress } from "../src/lib/tally-client";

describe("GST totals", () => {
  it("rounds to two decimals", () => {
    expect(round2(10.005)).toBe(10.01);
    expect(round2(1.0049999)).toBe(1);
  });

  it("computes intra-state CGST+SGST that sum to the header tax", () => {
    const t = computeTotals(
      [
        { description: "a", qty: 10, rate: 100, gstRate: 18 },
        { description: "b", qty: 3, rate: 250.5, gstRate: 18 },
      ],
      { companyStateCode: "27", clientStateCode: "27" },
    );
    expect(t.subtotal).toBe(1751.5);
    expect(t.taxable).toBe(1751.5);
    expect(round2(t.cgst + t.sgst)).toBe(315.27); // 18% of 1751.5 = 315.27
    expect(t.isInterState).toBe(false);
    expect(t.igst).toBe(0);
  });

  it("books IGST for inter-state invoices", () => {
    const t = computeTotals([{ description: "x", qty: 2, rate: 500, gstRate: 18 }], {
      companyStateCode: "27",
      clientStateCode: "29",
    });
    expect(t.isInterState).toBe(true);
    expect(t.cgst).toBe(0);
    expect(t.sgst).toBe(0);
    expect(t.igst).toBe(180);
  });

  it("allocates the header discount proportionally across lines", () => {
    const t = computeTotals(
      [
        { description: "a", qty: 1, rate: 1000, gstRate: 18 },
        { description: "b", qty: 1, rate: 1000, gstRate: 18 },
      ],
      { discount: 100, companyStateCode: "27", clientStateCode: "27" },
    );
    expect(t.taxable).toBe(1900);
    expect(t.lineAmounts[0]).toBe(950);
    expect(t.lineAmounts[1]).toBe(950);
    expect(round2(t.lineAmounts.reduce((a, b) => a + b, 0))).toBe(t.taxable);
  });

  it("rounds off the grand total to the whole rupee", () => {
    const t = computeTotals([{ description: "a", qty: 1, rate: 999.99, gstRate: 18 }], { companyStateCode: "27", clientStateCode: "27" });
    // 999.99 + 179.9982 = 1179.9882 → total 1180, round-off 0.01
    expect(t.total).toBe(1180);
    expect(t.roundOff).toBeCloseTo(0.01, 6);
  });

  it("unknown state codes default to intra-state", () => {
    const t = computeTotals([{ description: "a", qty: 1, rate: 100, gstRate: 18 }], { companyStateCode: null, clientStateCode: null });
    expect(t.isInterState).toBe(false);
  });
});

describe("GSTIN helpers", () => {
  it("extracts state codes", () => {
    expect(stateCodeFromGstin("27ABCDE1234F1Z5")).toBe("27");
    expect(stateCodeFromGstin("29AABCA1234B1Z5")).toBe("29");
    expect(stateCodeFromGstin("")).toBeNull();
    expect(stateCodeFromGstin("not-a-gstin")).toBeNull();
    expect(stateCodeFromGstin("99ABCDE1234F1Z5")).toBeNull(); // out of range
  });

  it("validates structure", () => {
    expect(isValidGstin("27ABCDE1234F1Z5")).toBe(true);
    expect(isValidGstin("27abc")).toBe(false);
    expect(isValidGstin(undefined)).toBe(true); // optional field
  });
});

describe("invoice numbering", () => {
  it("uses the Indian financial year", () => {
    expect(indianFinancialYear(new Date("2026-12-07"))).toBe("2026-27");
    expect(indianFinancialYear(new Date("2026-02-01"))).toBe("2025-26");
    expect(indianFinancialYear(new Date("2026-04-01"))).toBe("2026-27");
  });

  it("increments within the financial year", () => {
    const existing = ["INV-2026-27-0001", "INV-2026-27-0002"];
    expect(nextInvoiceNumber(new Date("2026-12-07"), "INV", existing)).toBe("INV-2026-27-0003");
  });

  it("starts at 1 for a fresh financial year", () => {
    expect(nextInvoiceNumber(new Date("2026-12-07"), "INV", ["INV-2025-26-0042"])).toBe("INV-2026-27-0001");
  });

  it("treats regex characters in a configured prefix literally", () => {
    expect(nextInvoiceNumber(new Date("2026-12-07"), "INV+", ["INV+-2026-27-0007"])).toBe("INV+-2026-27-0008");
  });
});

describe("amount in words", () => {
  it("formats Indian crores/lakh/thousands", () => {
    expect(amountInWordsINR(125000)).toContain("One Lakh");
    expect(amountInWordsINR(15000000)).toContain("One Crore");
    expect(amountInWordsINR(1180)).toBe("One Thousand One Hundred Eighty Rupees Only");
    expect(amountInWordsINR(0)).toBe("Zero Rupees Only");
    expect(amountInWordsINR(1.5)).toBe("One Rupee and Fifty Paise Only");
  });
});

describe("Tally XML", () => {
  const ledgers = { salesLedger: "Sales", cgstLedger: "CGST", sgstLedger: "SGST", igstLedger: "IGST", roundOffLedger: "Round Off" };

  it("escapes XML entities", () => {
    expect(xmlEscape('A & B <C> "D" \'E\'')).toBe("A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;");
  });

  it("formats dates as YYYYMMDD", () => {
    expect(tallyDate(new Date("2026-12-07"))).toBe("20261207");
    expect(tallyDate("2026-01-31")).toBe("20260131");
  });

  it("wraps messages in a full Import Data envelope", () => {
    const xml = envelope(["      <LEDGER></LEDGER>"], { reportName: "All Masters", version: "prime2.1" });
    expect(xml).toContain("<TALLYREQUEST>Import Data</TALLYREQUEST>");
    expect(xml).toContain("<REPORTNAME>All Masters</REPORTNAME>");
    expect(xml).toContain("<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>");
    expect(xml).toContain('xmlns="TALLY"');
    expect(xml).not.toContain('xmlns="UDF"');
  });

  it("switches the namespace for Tally.ERP 9", () => {
    const xml = envelope([], { version: "erp9" });
    expect(xml).toContain('xmlns="UDF"');
  });

  it("maps customers to Sundry Debtors and vendors to Sundry Creditors", () => {
    const customer = ledgerXml({ code: "ACME-IND", type: "CUSTOMER", gstin: "27AABCA1234B1Z5", state: "Maharashtra" });
    expect(customer).toContain("<PARENT>Sundry Debtors</PARENT>");
    expect(customer).toContain("<GSTIN>27AABCA1234B1Z5</GSTIN>");
    const vendor = ledgerXml({ code: "MANTRA", type: "VENDOR" });
    expect(vendor).toContain("<PARENT>Sundry Creditors</PARENT>");
  });

  it("builds a balanced sales voucher with party debit and Sales+tax credits", () => {
    const invoice = {
      number: "INV-2026-27-0001",
      date: "2026-12-01",
      subtotal: 1000,
      discount: 0,
      cgst: 90,
      sgst: 90,
      igst: 0,
      roundOff: 0,
      total: 1180,
      client: { code: "ACME-IND" },
      lines: [{ description: "Manpower", qty: 1, rate: 1000, amount: 1000 }],
    };
    const xml = voucherXml(invoice, ledgers);
    expect(xml).toContain("<VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>");
    expect(xml).toContain("<VOUCHERNUMBER>INV-2026-27-0001</VOUCHERNUMBER>");
    expect(xml).toContain("<PARTYLEDGERNAME>ACME-IND</PARTYLEDGERNAME>");
    // Party debit equals the gross total
    expect(xml).toMatch(/<LEDGERNAME>ACME-IND<\/LEDGERNAME>\s*<ISDEBIT>Yes<\/ISDEBIT>\s*<AMOUNT>1180\.00<\/AMOUNT>/);
    // Sales credit equals the taxable value
    expect(xml).toMatch(/<LEDGERNAME>Sales<\/LEDGERNAME>\s*<ISDEBIT>No<\/ISDEBIT>\s*<AMOUNT>1000\.00<\/AMOUNT>/);
    expect(xml).toMatch(/<LEDGERNAME>CGST<\/LEDGERNAME>\s*<ISDEBIT>No<\/ISDEBIT>\s*<AMOUNT>90\.00<\/AMOUNT>/);
  });

  it("expresses negative round-off as a debit with a positive amount", () => {
    const xml = voucherXml(
      {
        number: "X", date: "2026-12-01", subtotal: 100, discount: 0, cgst: 0, sgst: 0, igst: 0,
        roundOff: -0.4, total: 100, client: { code: "C" }, lines: [],
      },
      ledgers,
    );
    expect(xml).toMatch(/<LEDGERNAME>Round Off<\/LEDGERNAME>\s*<ISDEBIT>Yes<\/ISDEBIT>\s*<AMOUNT>0\.40<\/AMOUNT>/);
  });

  it("detects import errors inside an HTTP-200 Tally reply", () => {
    expect(tallyReplyHasErrors('<LINEERROR>Ledger "X" does not exist</LINEERROR>')).toBe(true);
    expect(tallyReplyHasErrors("<ERRORS>2</ERRORS>")).toBe(true);
    expect(tallyReplyHasErrors("<ERRORS>0</ERRORS>")).toBe(false);
    expect(tallyReplyHasErrors("<CREATED>5</CREATED>")).toBe(false);
  });

  it("validates version codes", () => {
    expect(isTallyVersion("prime2.1")).toBe(true);
    expect(isTallyVersion("erp9")).toBe(true);
    expect(isTallyVersion("prime9.9")).toBe(false);
    expect(isTallyVersion(undefined)).toBe(false);
  });
});

describe("Tally endpoint SSRF guards", () => {
  it("accepts loopback and RFC1918 literals", () => {
    expect(isPrivateLanAddress("127.0.0.1")).toBe(true);
    expect(isPrivateLanAddress("10.1.2.3")).toBe(true);
    expect(isPrivateLanAddress("192.168.1.20")).toBe(true);
    expect(isPrivateLanAddress("172.16.0.9")).toBe(true);
    expect(isPrivateLanAddress("172.31.255.1")).toBe(true);
    expect(isPrivateLanAddress("::1")).toBe(true);
    expect(isPrivateLanAddress("fd00::5")).toBe(true);
  });

  it("rejects public and metadata addresses", () => {
    expect(isPrivateLanAddress("8.8.8.8")).toBe(false);
    expect(isPrivateLanAddress("169.254.169.254")).toBe(false); // cloud metadata
    expect(isPrivateLanAddress("fd00:ec2::254")).toBe(false);
    expect(isPrivateLanAddress("example.com")).toBe(false);
  });

  it("allows localhost endpoints on port 9000 and rejects the rest", () => {
    expect(assertAllowedTallyEndpoint("http://localhost:9000").hostname).toBe("localhost");
    expect(assertAllowedTallyEndpoint("http://192.168.1.20:9000").hostname).toBe("192.168.1.20");
  });

  it("rejects public IPs, wrong ports, credentials and non-http schemes", () => {
    expect(() => assertAllowedTallyEndpoint("http://8.8.8.8:9000")).toThrow();
    expect(() => assertAllowedTallyEndpoint("http://localhost:8080")).toThrow();
    expect(() => assertAllowedTallyEndpoint("http://user:pass@localhost:9000")).toThrow();
    expect(() => assertAllowedTallyEndpoint("ftp://localhost:9000")).toThrow();
    expect(() => assertAllowedTallyEndpoint("not a url")).toThrow();
  });
});
