import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { phoneKey, remainingHeadcount, requisitionAmount, splitName, stageMoveProblem, STAGE_TRANSITIONS, LIVE_OFFER } from "@/lib/recruitment";
import { requisitionProblem } from "@/lib/handlers/requisition";
import { DEFAULT_OFFER_LETTER, offerProblem } from "@/lib/handlers/offer";
import { offerActions } from "@/app/api/recruitment/_lib";
import { getApprovalHandler } from "@/lib/approval-handlers";
import { placeholdersOf } from "@/lib/letters";

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe("recruitment rules", () => {
  it("allows only the hand-made stage moves", () => {
    expect(stageMoveProblem("APPLIED", "SCREENING")).toBeNull();
    expect(stageMoveProblem("APPLIED", "INTERVIEW")).toBeNull();
    expect(stageMoveProblem("REJECTED", "APPLIED")).toBeNull();
    expect(stageMoveProblem("APPLIED", "OFFER")).toMatch(/Make an offer/);
    expect(stageMoveProblem("OFFER", "HIRED")).toMatch(/Convert/);
    expect(stageMoveProblem("HIRED", "REJECTED")).toMatch(/hired candidate/);
    expect(stageMoveProblem("SCREENING", "APPLIED")).toMatch(/cannot move/);
    expect(stageMoveProblem("INTERVIEW", "INTERVIEW")).toMatch(/already/);
    expect(stageMoveProblem("NONSENSE", "APPLIED")).toMatch(/unknown/);
    expect(STAGE_TRANSITIONS.HIRED).toEqual([]);
    expect(LIVE_OFFER).toEqual(["DRAFT", "PENDING", "APPROVED", "SENT", "ACCEPTED"]);
  });

  it("compares phone numbers by their last ten digits", () => {
    expect(phoneKey("+91 98765-43210")).toBe("9876543210");
    expect(phoneKey("098765 43210")).toBe("9876543210");
    expect(phoneKey("12")).toBeNull();
    expect(phoneKey(null)).toBeNull();
  });

  it("prices a requisition as budget max x 12 x headcount", () => {
    expect(requisitionAmount(25000, 3)).toBe(900000);
    expect(requisitionAmount(null, 3)).toBeNull();
    expect(remainingHeadcount({ headcount: 3, filledCount: 1 })).toBe(2);
    expect(remainingHeadcount({ headcount: 1, filledCount: 1 })).toBe(0);
  });

  it("needs a reason, an explanation and one departing employee for a replacement", () => {
    const ok = { reason: "NEW_POSITION" as const, reasonNote: "Second shift starts in March", headcount: 2 };
    expect(requisitionProblem(ok)).toBeNull();
    expect(requisitionProblem({ ...ok, reason: undefined as never })).toMatch(/reason/);
    expect(requisitionProblem({ ...ok, reasonNote: "too short" })).toMatch(/10 characters/);
    expect(requisitionProblem({ ...ok, headcount: 0 })).toMatch(/at least 1/);
    expect(requisitionProblem({ ...ok, reason: "REPLACEMENT" })).toMatch(/employee being replaced/);
    expect(requisitionProblem({ ...ok, reason: "REPLACEMENT", replacesEmployeeId: "e1" })).toMatch(/headcount must be 1/);
    expect(requisitionProblem({ ...ok, reason: "REPLACEMENT", replacesEmployeeId: "e1", headcount: 1 })).toBeNull();
    expect(requisitionProblem({ ...ok, replacesEmployeeId: "e1" })).toMatch(/Only a replacement/);
    expect(requisitionProblem({ ...ok, budgetMonthlyMin: 30000, budgetMonthlyMax: 20000 })).toMatch(/minimum budget/);
    expect(requisitionProblem({ ...ok, budgetMonthlyMax: -1 })).toMatch(/negative/);
  });

  it("checks offer pay and dates", () => {
    const today = d("2026-12-24");
    const ok = { basicMonthly: 15000, ctcAnnual: 240000, joiningDate: d("2027-01-15"), expiresOn: d("2027-01-05") };
    expect(offerProblem(ok, today)).toBeNull();
    expect(offerProblem({ ...ok, ctcAnnual: 179999 }, today)).toMatch(/twelve months/);
    expect(offerProblem({ ...ok, basicMonthly: 0 }, today)).toMatch(/basic/);
    expect(offerProblem({ ...ok, joiningDate: d("2026-12-23") }, today)).toMatch(/joining date/);
    expect(offerProblem({ ...ok, expiresOn: d("2026-12-23") }, today)).toMatch(/expire in the past/);
    expect(offerProblem({ ...ok, expiresOn: d("2027-01-16") }, today)).toMatch(/on or before the joining date/);
  });

  it("offers the right buttons per offer status", () => {
    expect(offerActions("DRAFT", true)).toEqual(["submit", "withdraw"]);
    expect(offerActions("PENDING", false)).toEqual([]);
    expect(offerActions("ACCEPTED", false)).toEqual(["convert", "withdraw"]);
    expect(offerActions("CONVERTED", true)).toEqual([]);
  });

  it("uses only fillable placeholders in the default letter and registers both handlers", () => {
    expect(placeholdersOf(`${DEFAULT_OFFER_LETTER.subject}\n${DEFAULT_OFFER_LETTER.body}`).sort()).toEqual(
      ["basicMonthly", "candidateName", "companyName", "ctcAnnual", "date", "department", "designation", "expiresOn", "joiningDate", "plant", "refNo"],
    );
    expect(getApprovalHandler("RECRUITMENT_REQUISITION")).toBeDefined();
    expect(getApprovalHandler("OFFER")).toBeDefined();
    expect(splitName("Asha Rao Kulkarni")).toEqual({ firstName: "Asha", lastName: "Rao Kulkarni" });
    expect(splitName("Asha")).toEqual({ firstName: "Asha", lastName: "" });
  });
});
