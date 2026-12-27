/**
 * Nypun HRMS seed — demo company: a manufacturing plant + office.
 * Creates org structure, shifts, 12 employees with logins, 30 days of
 * realistic attendance (late arrivals, overtime, night shifts), leave,
 * payroll setup and manufacturing extras (contractor, safety, PPE, skills).
 *
 * Run: npm run db:seed   (or via `npm run demo`)
 */
import { PrismaClient, Prisma } from "@prisma/client";

/** Demo-only PIN for the shared terminal; HR issues real ones in Settings. */
const DEMO_TERMINAL_PIN = "1234";
import bcrypt from "bcryptjs";
import {
  netPunchMinutes,
  computeLateArrival,
  computeOvertime,
  parseHHMM,
  shiftWindow,
  DEFAULT_OT_RULES,
  DEFAULT_LATE_RULES,
  DEFAULT_PAYROLL_RULES,
  type SalaryComponent,
} from "../src/lib/rules";
import { computeTotals, DEFAULT_BILLING, nextInvoiceNumber } from "../src/lib/billing";
import { dateOnlyInTimeZone, zonedDateTimeToUtc } from "../src/lib/utils";
import { demoSeedRefusal } from "./seed-guard";

/** The demo company's timezone. Punch instants are generated from wall-clock
 *  shift times in this zone, so the seed gives the same data on a UTC server
 *  and on a developer laptop set to IST (or anywhere else). */
const COMPANY_TZ = "Asia/Kolkata";

const db = new PrismaClient();

// Deterministic PRNG (mulberry32): re-running the seed on a fresh database
// produces the same demo dataset instead of a new random one every time.
let rngState = 42;
function random() {
  rngState |= 0;
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

const rand = (min: number, max: number) => Math.floor(random() * (max - min + 1)) + min;
const pick = <T,>(arr: T[]): T => arr[rand(0, arr.length - 1)];

// Calendar math in UTC: @db.Date values are UTC-midnight, and local-time
// getters made seeded dates depend on the machine running the seed.
function dateOnly(d: Date) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function addDays(d: Date, days: number) {
  const n = new Date(d);
  n.setUTCDate(n.getUTCDate() + days);
  return n;
}
/** Wall-clock minutes after midnight on a calendar day, in COMPANY_TZ, as a
 *  UTC instant. Minutes past 1440 roll into the next day (overnight shifts). */
function atTime(day: Date, minutes: number) {
  const midnight = zonedDateTimeToUtc(day.toISOString().slice(0, 10), "00:00", COMPANY_TZ)!;
  return new Date(midnight.getTime() + minutes * 60_000 + rand(0, 59) * 1000);
}

async function main() {
  // This seed creates known-password demo logins (Admin@123 etc.). Refuse to
  // run against anything but a database on this machine unless explicitly
  // opted in (NODE_ENV alone is not a safe signal: a laptop can point at prod).
  const refusal = demoSeedRefusal(process.env);
  if (refusal) throw new Error(refusal);
  const existing = await db.company.findUnique({ where: { code: "NYPUN-DEMO" } });
  if (existing) {
    console.log("✅ Demo data already seeded (company NYPUN-DEMO exists). Nothing to do.");
    return;
  }

  console.log("🌱 Seeding Nypun HRMS demo...");
  console.log(`   Shared attendance terminal: employees use their employee code + PIN ${DEMO_TERMINAL_PIN} at /attendance-app`);
  console.log("   Labour provider portal: provider@shakti.example / Provider@123 — sees only Shakti's own workers");

  const company = await db.company.create({
    data: {
      name: "Nypun Industries Demo",
      code: "NYPUN-DEMO",
      legalName: "Nypun Industries Demo Pvt Ltd",
      country: "IN",
      currency: "INR",
      timezone: "Asia/Kolkata",
      // The demo plant uses labour providers, so the platform administrator has
      // switched the module on for it. Every other organization starts with it off.
      modulesJson: { contractors: true },
      settings: {
        create: {
          otRuleJson: DEFAULT_OT_RULES as unknown as Prisma.InputJsonObject,
          lateRuleJson: DEFAULT_LATE_RULES as unknown as Prisma.InputJsonObject,
          payrollJson: DEFAULT_PAYROLL_RULES as unknown as Prisma.InputJsonObject,
          weekOffDays: 0,
        },
      },
    },
  });

  // Locations (geo-fenced punch zones)
  const plant = await db.location.create({
    data: { companyId: company.id, name: "Plant 1 — Gate A", address: "MIDC Bhosari Industrial Area, Pune", state: "MH", geoLat: 18.6346, geoLng: 73.8467, geoFenceRadiusM: 300 },
  });
  const office = await db.location.create({
    data: { companyId: company.id, name: "Head Office", address: "B-7, Business Park, Hinjewadi, Pune", state: "MH", geoLat: 18.5913, geoLng: 73.7389, geoFenceRadiusM: 150 },
  });

  // Departments & designations
  const deptNames = [
    ["Production", "PROD"], ["Quality", "QUAL"], ["Maintenance", "MNT"], ["Human Resources", "HRD"], ["Finance", "FIN"],
  ] as const;
  const departments: Record<string, string> = {};
  for (const [name, code] of deptNames) {
    const d = await db.department.create({ data: { companyId: company.id, name, code } });
    departments[code] = d.id;
  }
  const desigTitles = [
    ["Operator", 1], ["Line Supervisor", 2], ["QC Inspector", 2], ["Maintenance Technician", 2], ["HR Executive", 3], ["Plant Manager", 4], ["Finance Manager", 4],
  ] as const;
  const designations: Record<string, string> = {};
  for (const [title, level] of desigTitles) {
    const d = await db.designation.create({ data: { companyId: company.id, title, level } });
    designations[title] = d.id;
  }

  // Shifts
  const shiftDefs = [
    { name: "General (Office)", code: "GEN", startTime: "09:00", endTime: "18:00", graceMinutes: 15, isNightShift: false, color: "#4F46E5" },
    { name: "Morning Shift A", code: "A", startTime: "06:00", endTime: "14:30", graceMinutes: 10, isNightShift: false, color: "#059669" },
    { name: "Afternoon Shift B", code: "B", startTime: "14:30", endTime: "23:00", graceMinutes: 10, isNightShift: false, color: "#F59E0B" },
    { name: "Night Shift C", code: "C", startTime: "22:00", endTime: "06:30", graceMinutes: 10, isNightShift: true, color: "#7C3AED" },
  ];
  const shifts: Record<string, { id: string; startTime: string; endTime: string; isNightShift: boolean; graceMinutes: number; breakMinutes: number }> = {};
  for (const s of shiftDefs) {
    const created = await db.shiftType.create({ data: { companyId: company.id, ...s } });
    shifts[s.code] = { id: created.id, startTime: created.startTime, endTime: created.endTime, isNightShift: created.isNightShift, graceMinutes: created.graceMinutes, breakMinutes: created.breakMinutes };
  }

  // Leave types
  const leaveDefs = [
    { name: "Casual Leave", code: "CL", annualQuota: 12, isCarryForward: false, requiresDocument: false },
    { name: "Earned Leave", code: "EL", annualQuota: 15, isCarryForward: true, maxCarryForward: 15, requiresDocument: false },
    { name: "Sick Leave", code: "SL", annualQuota: 7, isCarryForward: false, requiresDocument: true },
    { name: "Comp Off", code: "CO", annualQuota: 6, isCarryForward: true, maxCarryForward: 12, requiresDocument: false },
  ];
  const leaveTypes: Record<string, string> = {};
  for (const l of leaveDefs) {
    const t = await db.leaveType.create({ data: { companyId: company.id, ...l } });
    leaveTypes[l.code] = t.id;
  }

  // Holidays
  const y = new Date().getUTCFullYear();
  for (const [name, m, d] of [["Republic Day", 0, 26], ["Independence Day", 7, 15], ["Gandhi Jayanti", 9, 2], ["Diwali", 10, 1]] as const) {
    await db.holiday.create({ data: { companyId: company.id, name, date: dateOnly(new Date(Date.UTC(y, m, d))) } });
  }

  // Salary structure
  const structureComponents: SalaryComponent[] = [
    { code: "HRA", name: "House Rent Allowance", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 40 },
    { code: "CONV", name: "Conveyance Allowance", type: "EARNING", calcType: "FIXED", value: 1600 },
    { code: "SPL", name: "Special Allowance", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 15 },
  ];
  const structure = await db.salaryStructure.create({
    data: {
      companyId: company.id,
      name: "Default India",
      currency: "INR",
      componentsJson: structureComponents as unknown as Prisma.InputJsonObject,
      isDefault: true,
    },
  });

  // Employees
  interface EmpDef {
    code: string; first: string; last: string; email: string; password: string; role: "ADMIN" | "HR" | "MANAGER" | "EMPLOYEE";
    dept: string; desig: string; shift: string; location: string; salary: number; type?: "PERMANENT" | "CONTRACT";
  }
  const empDefs: EmpDef[] = [
    { code: "NYP001", first: "Priya", last: "Sharma", email: "admin@nypunhrms.dev", password: "Admin@123", role: "ADMIN", dept: "PROD", desig: "Plant Manager", shift: "GEN", location: "plant", salary: 65000 },
    { code: "NYP002", first: "Anjali", last: "Mehta", email: "hr@nypunhrms.dev", password: "Hr@123", role: "HR", dept: "HRD", desig: "HR Executive", shift: "GEN", location: "office", salary: 38000 },
    { code: "NYP003", first: "Ravi", last: "Patel", email: "manager@nypunhrms.dev", password: "Manager@123", role: "MANAGER", dept: "PROD", desig: "Line Supervisor", shift: "A", location: "plant", salary: 42000 },
    { code: "NYP004", first: "Vikram", last: "Singh", email: "worker1@nypunhrms.dev", password: "Worker@123", role: "EMPLOYEE", dept: "MNT", desig: "Maintenance Technician", shift: "B", location: "plant", salary: 26000 },
    { code: "NYP005", first: "Amit", last: "Kumar", email: "amit.kumar@nypunhrms.dev", password: "Worker@123", role: "EMPLOYEE", dept: "PROD", desig: "Operator", shift: "A", location: "plant", salary: 21000 },
    { code: "NYP006", first: "Sunita", last: "Devi", email: "sunita.devi@nypunhrms.dev", password: "Worker@123", role: "EMPLOYEE", dept: "PROD", desig: "Operator", shift: "B", location: "plant", salary: 21000 },
    { code: "NYP007", first: "Manoj", last: "Yadav", email: "manoj.yadav@nypunhrms.dev", password: "Worker@123", role: "EMPLOYEE", dept: "PROD", desig: "Operator", shift: "C", location: "plant", salary: 22000, type: "CONTRACT" },
    { code: "NYP008", first: "Kavita", last: "Joshi", email: "kavita.joshi@nypunhrms.dev", password: "Worker@123", role: "EMPLOYEE", dept: "QUAL", desig: "QC Inspector", shift: "A", location: "plant", salary: 28000 },
    { code: "NYP009", first: "Deepak", last: "Nair", email: "deepak.nair@nypunhrms.dev", password: "Worker@123", role: "EMPLOYEE", dept: "PROD", desig: "Operator", shift: "B", location: "plant", salary: 21500 },
    { code: "NYP010", first: "Rekha", last: "Gupta", email: "rekha.gupta@nypunhrms.dev", password: "Worker@123", role: "EMPLOYEE", dept: "FIN", desig: "Finance Manager", shift: "GEN", location: "office", salary: 55000 },
    { code: "NYP011", first: "Sanjay", last: "Mishra", email: "sanjay.mishra@nypunhrms.dev", password: "Worker@123", role: "EMPLOYEE", dept: "PROD", desig: "Operator", shift: "A", location: "plant", salary: 20500, type: "CONTRACT" },
    { code: "NYP012", first: "Pooja", last: "Iyer", email: "pooja.iyer@nypunhrms.dev", password: "Worker@123", role: "EMPLOYEE", dept: "HRD", desig: "HR Executive", shift: "GEN", location: "office", salary: 32000 },
  ];

  const employees: { id: string; def: EmpDef }[] = [];
  for (const def of empDefs) {
    const hash = await bcrypt.hash(def.password, 10);
    const emp = await db.employee.create({
      data: {
        companyId: company.id,
        employeeCode: def.code,
        firstName: def.first,
        lastName: def.last,
        email: def.email,
        phone: `9${rand(100000000, 999999999)}`,
        gender: ["Priya", "Anjali", "Sunita", "Kavita", "Rekha", "Pooja"].includes(def.first) ? "FEMALE" : "MALE",
        dateOfBirth: new Date(rand(1978, 2001), rand(0, 11), rand(1, 28)),
        dateOfJoining: addDays(new Date(), -rand(120, 900)),
        departmentId: departments[def.dept],
        designationId: designations[def.desig],
        locationId: def.location === "plant" ? plant.id : office.id,
        employmentType: def.type ?? "PERMANENT",
        status: "ACTIVE",
        defaultShiftId: shifts[def.shift].id,
        baseSalary: def.salary,
        bankName: "HDFC Bank",
        bankAccount: `5010${rand(10000000, 99999999)}`,
        bankIfsc: "HDFC0001234",
        panNumber: `ABCPD${rand(1000, 9999)}E`,
        uanNumber: `10${rand(1000000000, 9999999999)}`,
        pfNumber: `IN/PUN/${rand(100000, 999999)}`,
      },
    });

    // Demo PIN so the shared attendance terminal (code + PIN, for employees
    // without a smartphone) works out of the box. Real PINs are issued by HR in
    // Settings → Attendance terminal and are never stored in readable form.
    const user = await db.user.create({
      data: {
        email: def.email, passwordHash: hash, role: def.role, companyId: company.id, mustChangePassword: false,
        ...(def.role === "EMPLOYEE" ? { pinHash: await bcrypt.hash(DEMO_TERMINAL_PIN, 10), pinSetAt: new Date() } : {}),
      },
    });
    await db.employee.update({ where: { id: emp.id }, data: { userId: user.id } });

    await db.employeeSalary.create({
      data: { employeeId: emp.id, structureId: structure.id, basicAmount: def.salary, effectiveFrom: dateOnly(emp.dateOfJoining) },
    });

    employees.push({ id: emp.id, def });
  }

  // Manager: Ravi Patel supervises the production operators and the plant
  // maintenance technician (so Vikram's requests reach a manager too).
  const supervisor = employees.find((e) => e.def.code === "NYP003")!;
  for (const e of employees) {
    if (["NYP004", "NYP005", "NYP006", "NYP007", "NYP009", "NYP011"].includes(e.def.code)) {
      await db.employee.update({ where: { id: e.id }, data: { managerId: supervisor.id } });
    }
  }

  // Leave balances (current year)
  const year = new Date().getUTCFullYear();
  for (const e of employees) {
    for (const [code, entitled, cf] of [["CL", 12, 0], ["EL", 15, 5], ["SL", 7, 0], ["CO", 6, 0]] as const) {
      await db.leaveBalance.create({
        data: { employeeId: e.id, leaveTypeId: leaveTypes[code], year, entitled, carriedForward: cf, used: rand(0, 4) },
      });
    }
  }

  // Sample leave requests
  const amit = employees.find((e) => e.def.code === "NYP005")!;
  const sunita = employees.find((e) => e.def.code === "NYP006")!;
  await db.leaveRequest.create({
    data: {
      employeeId: amit.id, leaveTypeId: leaveTypes["CL"], startDate: addDays(new Date(), 3), endDate: addDays(new Date(), 4),
      days: 2, reason: "Family function at hometown", status: "PENDING",
    },
  });
  // A pending request reserves its days, exactly as POST /api/leave does.
  await db.leaveBalance.updateMany({
    where: { employeeId: amit.id, leaveTypeId: leaveTypes["CL"], year: addDays(new Date(), 3).getUTCFullYear() },
    data: { pending: { increment: 2 } },
  });
  await db.leaveRequest.create({
    data: {
      employeeId: sunita.id, leaveTypeId: leaveTypes["SL"], startDate: addDays(new Date(), -10), endDate: addDays(new Date(), -10),
      days: 1, reason: "Fever", status: "APPROVED", reviewedAt: addDays(new Date(), -11), reviewNote: "Get well soon",
    },
  });

  // 30 days of attendance using the real rule engines
  const otRules = DEFAULT_OT_RULES;
  const lateRules = DEFAULT_LATE_RULES;
  const holidaySet = new Set(
    (await db.holiday.findMany({ where: { companyId: company.id } })).map((h) => h.date.toISOString().slice(0, 10))
  );
  const seedNow = new Date();
  const companyToday = dateOnlyInTimeZone(seedNow, COMPANY_TZ);

  let lateMarksTotal = 0;
  let otLogsTotal = 0;
  // Cover the whole previous month as well, so the demo can run a complete
  // payroll for it (a rolling 30-day window left its first days as LOP).
  const attendanceStart = new Date(Date.UTC(companyToday.getUTCFullYear(), companyToday.getUTCMonth() - 1, 1));
  const attendanceDays = Math.round((companyToday.getTime() - attendanceStart.getTime()) / 86_400_000);

  for (const e of employees) {
    const shift = shifts[e.def.shift];
    const win = shiftWindow(shift.startTime, shift.endTime, shift.breakMinutes);
    const site = e.def.location === "office" ? office : plant;
    let monthLateCount = 0;
    let lateMonth = -1;

    for (let i = attendanceDays; i >= 0; i--) {
      const day = addDays(companyToday, -i);
      if (day.getUTCMonth() !== lateMonth) {
        // late-mark escalation counts per calendar month
        lateMarksTotal += monthLateCount;
        monthLateCount = 0;
        lateMonth = day.getUTCMonth();
      }
      const dow = day.getUTCDay();
      const isSunday = dow === 0;
      // One company-wide weekly off (Sunday), matching CompanySettings.weekOffDays
      // that payroll uses; a 5-day office week would show Saturdays as LOP.
      if (isSunday) continue;
      if (holidaySet.has(day.toISOString().slice(0, 10))) continue;

      // ~7% absent
      if (random() < 0.07) {
        await db.attendanceRecord.create({
          data: { companyId: company.id, employeeId: e.id, date: day, shiftTypeId: shift.id, status: "ABSENT" },
        });
        continue;
      }

      // Check-in: sometimes late (10-30 min beyond start)
      const lateRoll = random();
      const lateMinutes = lateRoll < 0.16 ? rand(lateRules.graceMinutes + 2, lateRules.graceMinutes + 25) : rand(0, Math.min(5, lateRules.graceMinutes));
      const checkIn = atTime(day, parseHHMM(shift.startTime) + lateMinutes);
      // Today: nobody has punched in for a shift that has not started yet.
      if (checkIn > seedNow) continue;

      const lateComputation = computeLateArrival(parseHHMM(shift.startTime), checkIn, { ...lateRules, graceMinutes:shift.graceMinutes }, monthLateCount, COMPANY_TZ, win.end);
      if (lateComputation.isLate) monthLateCount++;

      // Overtime on ~28% of days: 40-110 extra minutes
      const otRoll = random();
      const extraOt = otRoll < 0.28 ? rand(otRules.minMinutesPerBlock + 10, 110) : 0;
      const earlyLeave = otRoll > 0.9 ? rand(5, 20) : 0;

      const checkOutMinutes = win.end + extraOt - earlyLeave;
      const plannedCheckOut = atTime(day, checkOutMinutes);
      // A shift still in progress has an open punch (no check-out yet).
      const checkOut = plannedCheckOut > seedNow ? null : plannedCheckOut;

      const workedMinutes = checkOut ? netPunchMinutes(Math.round((checkOut.getTime() - checkIn.getTime()) / 60000),win.scheduledMinutes,shift.breakMinutes) : 0;

      const ot = computeOvertime({
        shiftStart: win.start,
        scheduledMinutes: win.scheduledMinutes,
        workedMinutes,
        checkInDate: day,
        isHoliday: false,
        isWeekOff: false,
        isNightShift: shift.isNightShift,
        rules: otRules,
      });

      const status = lateComputation.isLate ? "LATE" : "PRESENT";

      await db.attendanceRecord.create({
        data: {
          companyId: company.id,
          employeeId: e.id,
          date: day,
          shiftTypeId: shift.id,
          checkInAt: checkIn,
          checkOutAt: checkOut,
          // Punches land inside the employee's own geo-fence (±~100 m).
          checkInGeoLat: site.geoLat! + (random() - 0.5) * 0.0015,
          checkInGeoLng: site.geoLng! + (random() - 0.5) * 0.0015,
          checkOutGeoLat: checkOut ? site.geoLat! + (random() - 0.5) * 0.0015 : null,
          checkOutGeoLng: checkOut ? site.geoLng! + (random() - 0.5) * 0.0015 : null,
          source: pick(["PWA", "PWA", "BIOMETRIC"]),
          status,
          lateMinutes: lateComputation.lateMinutes,
          earlyLeaveMinutes: earlyLeave,
          workedMinutes,
          otMinutes: ot.cappedOtMinutes,
        },
      });

      if (ot.cappedOtMinutes >= otRules.minMinutesPerBlock) {
        await db.overtimeLog.create({
          data: {
            companyId: company.id,
            employeeId: e.id,
            date: day,
            shiftTypeId: shift.id,
            otType: shift.isNightShift ? "NIGHT" : "WEEKDAY",
            actualMinutes: ot.cappedOtMinutes,
            multiplier: ot.multiplier,
            status: "APPROVED",
            approvedAt: checkOut,
            reason: ot.capped ? "Capped by policy" : "Auto-detected from punch data",
          },
        });
        otLogsTotal++;
      }
    }
    lateMarksTotal += monthLateCount;
  }

  // Manufacturing extras
  const contractor = await db.contractor.create({
    data: {
      companyId: company.id,
      name: "Shakti Manpower Services",
      licenseNo: "CL/PUN/2023/4587",
      contactPerson: "Suresh Kadam",
      phone: "9822011223",
      complianceJson: { licenceExpiry: `${y + 1}-03-31`, wageRegisterUpdated: true },
    },
  });
  for (const [name, badge, trade] of [["Ramesh Pawar", "C-101", "Fitter"], ["Iqbal Sheikh", "C-102", "Welder"], ["Ganesh Salunkhe", "C-103", "Helper"]] as const) {
    await db.contractorWorker.create({ data: { contractorId: contractor.id, name, badgeNo: badge, trade, idProof: "Aadhaar (on file)" } });
  }
  // Demo provider login: the supplier sees only its own workers.
  const providerUser = await db.user.create({
    data: { companyId: company.id, email: "provider@shakti.example", passwordHash: await bcrypt.hash("Provider@123", 10), role: "CONTRACTOR", mustChangePassword: false },
  });
  await db.contractor.update({ where: { id: contractor.id }, data: { userId: providerUser.id } });

  // Numbered like the app numbers reports (INC/<year>/<4 digits>, src/lib/safety.ts).
  const incidentReportedAt = addDays(new Date(), -12);
  await db.safetyIncident.create({
    data: {
      companyId: company.id, incidentNo: `INC/${incidentReportedAt.getUTCFullYear()}/0001`, locationId: plant.id, employeeId: supervisor.id,
      type: "NEAR_MISS", severity: "LOW", description: "Pallet near miss at loading bay — no injury",
      correctiveAction: "Floor markings repainted; fork-lift speed limiter set", status: "CLOSED",
      reportedAt: incidentReportedAt, closedAt: addDays(new Date(), -9),
    },
  });

  for (const e of employees.slice(4, 8)) {
    await db.pPEIssue.create({
      data: { employeeId: e.id, item: pick(["Safety shoes", "Helmet", "Cut-resistant gloves", "Goggles"]), issuedAt: addDays(new Date(), -rand(5, 40)), returnDueAt: addDays(new Date(), 150) },
    });
  }

  // Skills matrix
  const skillDefs: [string, string, number][] = [
    ["Machine Operation", "MACHINE_OPS", 4],
    ["Safety Induction", "SAFETY", 5],
    ["Quality Checks", "QUALITY", 3],
    ["Basic IT", "IT", 3],
  ];
  const skills: Record<string, string> = {};
  for (const [name, category, target] of skillDefs) {
    const s = await db.skill.create({ data: { companyId: company.id, name, category, targetLevel: target } });
    skills[name] = s.id;
  }
  for (const e of employees) {
    for (const name of ["Machine Operation", "Safety Induction", "Quality Checks", "Basic IT"]) {
      if (random() < 0.7) {
        await db.employeeSkill.create({
          data: { employeeId: e.id, skillId: skills[name], level: rand(2, 5), certifiedAt: addDays(new Date(), -rand(30, 400)) },
        });
      }
    }
  }

  // Training + announcement
  const training = await db.trainingProgram.create({
    data: { companyId: company.id, title: "Fire Safety & Evacuation Drill", category: "SAFETY", description: "Quarterly mandatory drill for plant staff", durationHrs: 2, isMandatory: true },
  });
  for (const e of employees.slice(0, 8)) {
    await db.trainingAssignment.create({
      data: { programId: training.id, employeeId: e.id, dueDate: addDays(new Date(), 14), completedAt: random() < 0.5 ? addDays(new Date(), -rand(1, 10)) : null, score: rand(60, 98) },
    });
  }

  await db.announcement.create({
    data: { companyId: company.id, title: "Fire safety drill — Friday 11 AM", body: "All plant staff to assemble at Gate A. Office staff join via the lobby screen.", audience: "ALL" },
  });
  await db.announcement.create({
    data: { companyId: company.id, title: "Overtime drive for export orders", body: "Shift B and C may see planned OT this week — requests go through your supervisor.", audience: "ALL" },
  });

  // ---------- Billing & Tally demo data ----------
  // Company GST settings live in CompanySettings.billingJson (editable in Settings).
  await db.companySettings.update({
    where: { companyId: company.id },
    data: {
      billingJson: {
        companyGstin: "27AAECN1234F1ZQ",
        companyStateCode: "27",
        companyAddress: "Plot 14, MIDC Phase 2, Bhosari, Pune 411026",
        companyBank: "HDFC Bank a/c 50200xxxx21, IFSC HDFC0000123",
        invoicePrefix: DEFAULT_BILLING.invoicePrefix,
        tallyEndpoint: DEFAULT_BILLING.tallyEndpoint,
        tallyVersion: DEFAULT_BILLING.tallyVersion,
        salesLedger: DEFAULT_BILLING.salesLedger,
        cgstLedger: DEFAULT_BILLING.cgstLedger,
        sgstLedger: DEFAULT_BILLING.sgstLedger,
        igstLedger: DEFAULT_BILLING.igstLedger,
        roundOffLedger: DEFAULT_BILLING.roundOffLedger,
        defaultGstRate: 18,
        termsText: "Payment due within 15 days of invoice date. Interest @18% p.a. on delayed payments.",
      },
    },
  });

  const clients: Record<string, string> = {};
  const clientDefs = [
    ["ACME-IND", "Acme Industries Pvt Ltd", "27AABCA1234B1Z5", "Maharashtra", "CUSTOMER"],
    ["SUNRISE-ENGG", "Sunrise Engineering Works", "29AACCS9876D1Z2", "Karnataka", "CUSTOMER"],
    ["MANTRA-SUPPLY", "Mantra Tooling Supplies", "27AAFCM5678E1Z9", "Maharashtra", "VENDOR"],
  ] as const;
  for (const [code, name, gstin, state, type] of clientDefs) {
    const c = await db.client.create({
      data: {
        companyId: company.id,
        code,
        name,
        type,
        gstin,
        state,
        city: state === "Maharashtra" ? "Pune" : "Bengaluru",
        addressLine1: code === "ACME-IND" ? "Survey 210, Chakan MIDC, Pune 410501" : code === "SUNRISE-ENGG" ? "Peenya Industrial Area, Bengaluru 560058" : "Bhosari, Pune 411026",
        pincode: code === "SUNRISE-ENGG" ? "560058" : "411026",
        contactPerson: code === "ACME-IND" ? "Rohit Deshpande" : code === "SUNRISE-ENGG" ? "Anitha Rao" : "Farhan Shaikh",
        phone: "+91 98" + String(rand(10000000, 99999999)),
        isActive: true,
      },
    });
    clients[code] = c.id;
  }

  // Sample invoices: one paid+synced, one issued (pending Tally sync), one draft.
  const invoiceDefs: {
    code: string;
    daysAgo: number;
    status: string;
    paid: number;
    notes: string;
    lines: { description: string; hsnCode: string; qty: number; rate: number; gstRate: number }[];
  }[] = [
    {
      code: "ACME-IND",
      daysAgo: 40,
      status: "PAID",
      paid: 0, // computed below
      notes: "Manpower supply — previous month",
      lines: [
        { description: "Manpower supply — 12 operators x 26 days", hsnCode: "998514", qty: 312, rate: 450, gstRate: 18 },
        { description: "Supervisor deployment", hsnCode: "998514", qty: 26, rate: 1200, gstRate: 18 },
      ],
    },
    {
      code: "SUNRISE-ENGG",
      daysAgo: 6,
      status: "ISSUED",
      paid: 0,
      notes: "Contract staffing — current month (inter-state, IGST)",
      lines: [
        { description: "Contract staffing — 8 fitters x 24 days", hsnCode: "998514", qty: 192, rate: 520, gstRate: 18 },
        { description: "Safety induction for new batch", hsnCode: "998547", qty: 1, rate: 7500, gstRate: 18 },
      ],
    },
    {
      code: "ACME-IND",
      daysAgo: 0,
      status: "DRAFT",
      paid: 0,
      notes: "Draft — review before issuing",
      lines: [{ description: "Manpower supply — estimated hours", hsnCode: "998514", qty: 160, rate: 480, gstRate: 18 }],
    },
  ];

  const issuedNumbers: string[] = [];
  for (const def of invoiceDefs) {
    const date = addDays(dateOnlyInTimeZone(new Date(), COMPANY_TZ), -def.daysAgo);
    const totals = computeTotals(def.lines, { companyStateCode: "27", clientStateCode: def.code === "SUNRISE-ENGG" ? "29" : "27" });
    // Same PREFIX-FY-#### numbering the app uses (Indian financial year).
    const number = nextInvoiceNumber(date, DEFAULT_BILLING.invoicePrefix, issuedNumbers);
    issuedNumbers.push(number);
    const paid = def.status === "PAID" ? totals.total : def.paid;
    await db.invoice.create({
      data: {
        companyId: company.id,
        clientId: clients[def.code],
        number,
        date,
        dueDate: addDays(date, 15),
        status: def.status as never,
        subtotal: totals.subtotal,
        discount: totals.discount,
        cgst: totals.cgst,
        sgst: totals.sgst,
        igst: totals.igst,
        roundOff: totals.roundOff,
        total: totals.total,
        amountPaid: paid,
        notes: def.notes,
        termsText: "Payment due within 15 days of invoice date.",
        tallySyncedAt: def.status === "PAID" ? addDays(date, 1) : null,
        tallySyncVersion: def.status === "PAID" ? DEFAULT_BILLING.tallyVersion : null,
        lines: { create: def.lines.map((l, i) => ({ description: l.description, hsnCode: l.hsnCode, qty: l.qty, rate: l.rate, gstRate: l.gstRate, amount: totals.lineAmounts[i] })) },
      },
    });
  }

  console.log("✅ Seed complete:");
  console.log(`   • ${employees.length} employees (12 login accounts)`);
  console.log("   • 3 billing clients, 3 sample invoices (paid+synced / issued / draft)");
  console.log(`   • ${attendanceDays + 1} days attendance (from ${attendanceStart.toISOString().slice(0, 10)}), ${lateMarksTotal} late marks, ${otLogsTotal} overtime logs`);
  console.log("   • Sign in: admin@nypunhrms.dev / Admin@123 · hr@nypunhrms.dev / Hr@123 · worker1@nypunhrms.dev / Worker@123");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
