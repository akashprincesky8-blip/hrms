import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
vi.mock("@/lib/db", () => ({ db: {} }));
import { gratuityPreview, assertGratuityAmount } from "../src/lib/settlement-gratuity";

const employee = { id:"e",employeeCode:"E",firstName:"Test",lastName:"Person",dateOfJoining:new Date("2015-01-01"),dateOfLeaving:new Date("2020-01-01") };
const salary = () => ({ basicAmount:20000, effectiveFrom:new Date("2019-01-01"),structure:{componentsJson:[{code:"DA",name:"Dearness allowance",type:"EARNING",calcType:"FIXED",value:6000}]}});
let findEmployee: ReturnType<typeof vi.fn>;
let findSalary: ReturnType<typeof vi.fn>;
let findRevision: ReturnType<typeof vi.fn>;
let tx: Prisma.TransactionClient;
beforeEach(() => {
  findEmployee = vi.fn().mockResolvedValue(employee);
  findSalary = vi.fn().mockResolvedValue(salary());
  findRevision = vi.fn().mockResolvedValue(null);
  tx = { employee:{findFirst:findEmployee},employeeSalary:{findUnique:findSalary},salaryRevision:{findFirst:findRevision},statutoryRule:{findMany:vi.fn().mockResolvedValue([])} } as unknown as Prisma.TransactionClient;
});
afterEach(() => vi.unstubAllEnvs());

describe("verified settlement gratuity", () => {
  it("reads tenant-scoped dates and fixed DA from the supplied transaction", async () => {
    const result = await gratuityPreview("c","E",tx);
    expect(result).toMatchObject({basicMonthly:20000,dearnessAllowanceMonthly:6000,amount:75000});
    expect(findEmployee).toHaveBeenCalledWith(expect.objectContaining({where:{companyId:"c",employeeCode:"E",status:"EXITED"}}));
    expect(findSalary).toHaveBeenCalledWith({where:{employeeId:"e"},include:{structure:true}});
  });
  it("includes percentage DA but not deductions or unrelated earnings", async () => {
    const value = salary();
    value.structure.componentsJson = [
      {code:"da",name:"DA",type:"EARNING",calcType:"PERCENT_OF_BASIC",value:30},
      {code:"HRA",name:"HRA",type:"EARNING",calcType:"FIXED",value:999},
      {code:"RECOVERY",name:"Recovery",type:"DEDUCTION",calcType:"FIXED",value:200},
    ];
    findSalary.mockResolvedValue(value);
    expect(await gratuityPreview("c","E",tx)).toMatchObject({dearnessAllowanceMonthly:6000,amount:75000});
  });
  it("fails closed on missing, future or invalid wages and propagates DB failures", async () => {
    // No salary row and no usable baseSalary (missing or zero) is still no wage at all.
    for (const baseSalary of [undefined, 0]) {
      findEmployee.mockResolvedValue({...employee,baseSalary});
      findSalary.mockResolvedValue(null);
      await expect(gratuityPreview("c","E",tx)).rejects.toMatchObject({status:409});
    }
    findEmployee.mockResolvedValue({...employee,baseSalary:30000});
    for (const value of [{...salary(),effectiveFrom:new Date("2021-01-01")}, {...salary(),basicAmount:0}]) {
      findSalary.mockResolvedValue(value);
      await expect(gratuityPreview("c","E",tx)).rejects.toMatchObject({status:409});
    }
    findSalary.mockRejectedValue(new Error("database unavailable"));
    await expect(gratuityPreview("c","E",tx)).rejects.toThrow("database unavailable");
  });
  it("falls back to the payroll basis (baseSalary, no DA) for employees without a salary row", async () => {
    findEmployee.mockResolvedValue({...employee,baseSalary:26000});
    findSalary.mockResolvedValue(null);
    const result = await gratuityPreview("c","E",tx);
    // 5 completed years x 15/26 x 26,000 = 75,000
    expect(result).toMatchObject({basicMonthly:26000,dearnessAllowanceMonthly:0,amount:75000,wageSource:"EMPLOYEE_BASE_SALARY"});
  });
  it("uses the basic revision in force on the last working day, as payroll does", async () => {
    findRevision.mockResolvedValue({basicAmount:26000});
    findSalary.mockResolvedValue({...salary(),structure:{componentsJson:[]}});
    const result = await gratuityPreview("c","E",tx);
    expect(result).toMatchObject({basicMonthly:26000,amount:75000,wageSource:"SALARY_REVISION"});
    expect(findRevision).toHaveBeenCalledWith(expect.objectContaining({where:{employeeId:"e",effectiveFrom:{lte:employee.dateOfLeaving}},orderBy:{effectiveFrom:"desc"}}));
  });
  it("rejects unknown employees and missing exit dates", async () => {
    for (const value of [null, {...employee,dateOfLeaving:null}]) {
      findEmployee.mockResolvedValue(value);
      await expect(gratuityPreview("c","E",tx)).rejects.toMatchObject({status:404});
    }
  });
  it("requires explicit reviewed opt-in for shortened service", async () => {
    findEmployee.mockResolvedValue({...employee,dateOfLeaving:new Date("2019-09-01")});
    expect((await gratuityPreview("c","E",tx)).eligible).toBe(false);
    vi.stubEnv("GRATUITY_ALLOW_240_DAYS","true");
    expect((await gratuityPreview("c","E",tx)).eligible).toBe(true);
  });
  it("rejects amounts above entitlement even below the ceiling", () => {
    expect(() => assertGratuityAmount(75000.01,75000)).toThrow(/computed entitlement/);
    expect(() => assertGratuityAmount(1,0)).toThrow();
    expect(() => assertGratuityAmount(75000,75000)).not.toThrow();
    expect(() => assertGratuityAmount(0,0)).not.toThrow();
  });
});
