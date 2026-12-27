"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  MapPin, Wallet, Files, MessagesSquare, ListChecks, Scale, Lock, Network, DoorOpen, PencilLine, Fingerprint,
  Layers, TrendingUp, PauseCircle, Coins, HeartPulse, UtensilsCrossed, Calculator, FileSpreadsheet, FileText, FileUp,
  UserPlus, Target, GraduationCap, Package, Gavel, ShieldCheck, HardHat, BellRing, ClipboardCheck, Gauge, Table2,
  LayoutDashboard,
  Users,
  Clock,
  Timer,
  CalendarRange,
  CalendarDays,
  Banknote,
  Receipt,
  FileBarChart,
  Settings,
  LogOut,
  KeyRound,
  Menu,
  X,
  MoreHorizontal,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { PwaRegister, InstallButton, NetworkStatus, SyncStatus, PushToggle, clearDeviceData } from "./pwa-register";
import { toast, useFocusTrap } from "./ui";
import dynamic from "next/dynamic";

// Floating AI widget: load after first paint so it stays off the critical
// bundle every page pays for.
// If its chunk can't load (offline before first use), render nothing instead
// of letting a ChunkLoadError take down the whole page.
const AiAssistant = dynamic(
  () => import("./ai-assistant").then((m) => m.AiAssistant).catch(() => function AiUnavailable() { return null; }),
  { ssr: false },
);

export interface SessionUser {
  name: string;
  role: string;
  email: string;
  company: string;
  /** Modules the platform administrator enabled for this organization. */
  modules?: { contractors?: boolean };
  /** Temporary password not yet changed: every other API answers 403. */
  mustChangePassword?: boolean;
}

const NAV = [
  { group: "Workday", href: "/dashboard", label: "Dashboard", icon: LayoutDashboard, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Workday", href: "/approvals", label: "Approvals", icon: ListChecks, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Workday", href: "/attendance", label: "Attendance", icon: Clock, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Workday", href: "/attendance/lock", label: "Attendance lock", icon: Lock, roles: ["ADMIN", "HR", "MANAGER"] },
  { group: "Workday", href: "/attendance/corrections", label: "Attendance corrections", icon: PencilLine, roles: ["ADMIN", "HR"] },
  { group: "Workday", href: "/attendance/devices", label: "Attendance devices", icon: Fingerprint, roles: ["ADMIN", "HR"] },
  { group: "Workday", href: "/leave", label: "Leave", icon: CalendarDays, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Workday", href: "/overtime", label: "Overtime", icon: Timer, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Workday", href: "/shifts", label: "Shifts", icon: CalendarRange, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Workday", href: "/field", label: "Sites & gate passes", icon: MapPin, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Workday", href: "/gate", label: "Visitors & vehicles", icon: ShieldCheck, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Workday", href: "/safety", label: "Safety incidents", icon: HardHat, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Pay", href: "/payroll", label: "Payroll", icon: Banknote, roles: ["ADMIN", "HR"] },
  { group: "Pay", href: "/payroll", label: "My payslips", icon: Banknote, roles: ["MANAGER", "EMPLOYEE"] },
  { group: "Pay", href: "/finance", label: "Expenses & advances", icon: Wallet, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Pay", href: "/compensation", label: "Pay policies", icon: Banknote, roles: ["ADMIN", "HR"] },
  { group: "Pay", href: "/payroll/structures", label: "Salary structures", icon: Layers, roles: ["ADMIN", "HR"] },
  { group: "Pay", href: "/payroll/increments", label: "Increments", icon: TrendingUp, roles: ["ADMIN", "HR", "MANAGER"] },
  { group: "Pay", href: "/payroll/holds", label: "Salary holds", icon: PauseCircle, roles: ["ADMIN", "HR"] },
  { group: "Pay", href: "/leave/encashment", label: "Leave encashment", icon: Coins, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Pay", href: "/benefits", label: "Insurance & benefits", icon: HeartPulse, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Pay", href: "/canteen", label: "Canteen", icon: UtensilsCrossed, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Pay", href: "/tax", label: "Tax declaration", icon: Calculator, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Pay", href: "/tax/register", label: "TDS register", icon: FileSpreadsheet, roles: ["ADMIN", "HR"] },
  { group: "Pay", href: "/tax/form16", label: "Form 16", icon: FileText, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "Pay", href: "/invoices", label: "Invoices & Tally", icon: Receipt, roles: ["ADMIN", "HR", "MANAGER"] },
  { group: "People", href: "/employees", label: "Employees", icon: Users, roles: ["ADMIN", "HR", "MANAGER"] },
  { group: "People", href: "/documents", label: "Documents", icon: Files, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "People", href: "/org", label: "Org chart", icon: Network, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "People", href: "/separations", label: "Resignation & exit", icon: DoorOpen, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "People", href: "/settlements", label: "Full & final", icon: Files, roles: ["ADMIN", "HR"] },
  { group: "People", href: "/recruitment", label: "Recruitment", icon: UserPlus, roles: ["ADMIN", "HR", "MANAGER"] },
  { group: "People", href: "/performance", label: "Performance", icon: Target, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "People", href: "/training", label: "Training & skills", icon: GraduationCap, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "People", href: "/assets", label: "Assets", icon: Package, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "People", href: "/disciplinary", label: "Disciplinary", icon: Gavel, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { group: "People", href: "/letters", label: "Letters", icon: FileText, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  // Only shown when the platform administrator enabled the labour module for
  // this organization; organizations without labour providers never see it.
  { group: "People", href: "/contractors", label: "Contractors", icon: Users, roles: ["ADMIN", "HR"], module: "contractors" as const },
  // Labour-provider portal: its own, single entry.
  { group: "People", href: "/supplier", label: "My workers", icon: Users, roles: ["CONTRACTOR"], providerHome: true },
  { group: "People", href: "/supplier/compliance", label: "Compliance", icon: ClipboardCheck, roles: ["CONTRACTOR"] },
  { group: "People", href: "/tasks", label: "HR & Admin tasks", icon: MessagesSquare, roles: ["ADMIN", "HR"] },
  { group: "Control", href: "/control-tower", label: "Control tower", icon: Gauge, roles: ["ADMIN", "HR"] },
  { group: "Control", href: "/reports", label: "Reports", icon: FileBarChart, roles: ["ADMIN", "HR", "MANAGER"] },
  { group: "Control", href: "/reports/builder", label: "Report builder", icon: Table2, roles: ["ADMIN", "HR", "MANAGER"] },
  { group: "Control", href: "/compliance", label: "Statutory rules", icon: Scale, roles: ["ADMIN", "HR"] },
  { group: "Control", href: "/compliance/filings", label: "PF, ESI & PT returns", icon: FileUp, roles: ["ADMIN", "HR"] },
  { group: "Control", href: "/alerts", label: "Expiry alerts", icon: BellRing, roles: ["ADMIN", "HR"] },
  { group: "Control", href: "/contractors/compliance", label: "Contractor compliance", icon: ClipboardCheck, roles: ["ADMIN", "HR"], module: "contractors" as const },
  { group: "Control", href: "/settings", label: "Settings", icon: Settings, roles: ["ADMIN", "HR"] },
];

/** Mobile bottom bar: the most used screens per role, plus "More" for the full menu. */
const BOTTOM: Record<string, string[]> = {
  EMPLOYEE: ["/dashboard", "/attendance", "/leave", "/payroll"],
  MANAGER: ["/dashboard", "/attendance", "/leave", "/overtime"],
  HR: ["/dashboard", "/attendance", "/leave", "/employees"],
  ADMIN: ["/dashboard", "/attendance", "/employees", "/payroll"],
};

/**
 * Mobile menu drawer: a modal dialog. Focus moves to its close button when
 * it opens, Tab stays inside it, Escape or a tap outside closes it, and focus
 * returns to the menu button afterwards.
 */
function MobileDrawer({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useFocusTrap(ref, true);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCloseRef.current(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div ref={ref} className="fixed inset-0 z-50 md:hidden" role="dialog" aria-modal="true" aria-label="Menu">
      <div className="absolute inset-0 bg-slate-900/60" onClick={onClose} />
      <aside className="absolute left-0 top-0 h-full w-72 max-w-[85vw] bg-gradient-to-b from-brand-800 to-brand-900 pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)]">
        <button type="button" aria-label="Close menu" className="absolute right-2 top-[calc(env(safe-area-inset-top)+0.5rem)] grid h-11 w-11 place-items-center text-white/80" onClick={onClose}>
          <X size={20} />
        </button>
        {children}
      </aside>
    </div>
  );
}

export function AppShell({ user, children }: { user: SessionUser; children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  // Managers do not build reports by default (reports.build is HR/admin); for
  // them the builder page is the list of reports shared with them.
  const items = NAV.filter((n) => n.roles.includes(user.role) && (!("module" in n && n.module) || user.modules?.contractors))
    .map((n) => (n.href === "/reports/builder" && user.role === "MANAGER" ? { ...n, label: "Saved reports" } : n));
  const isProvider = user.role === "CONTRACTOR";
  // Until the temporary password is changed every other API answers 403, so
  // skip the background calls (badge, push, assistant) that would only fail.
  const locked = !!user.mustChangePassword;
  const showAssistant = !isProvider && !locked;
  // Highlight only the most specific matching entry (/attendance/lock, not also /attendance).
  const activeHref = items.map((n) => n.href).filter((href) => pathname === href || pathname.startsWith(`${href}/`)).sort((x, y) => y.length - x.length)[0];
  const bottom = (BOTTOM[user.role] ?? []).map((href) => items.find((n) => n.href === href)).filter((n): n is (typeof items)[number] => !!n);

  // Desktop shortcuts: Alt+1…9 opens the n-th menu item.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || !/^[1-9]$/.test(e.key)) return;
      const target = items[Number(e.key) - 1];
      if (target) { e.preventDefault(); router.push(target.href); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, router]);

  // Number fields: a cleared controlled field snaps back to "0", so typing
  // produced "022". Select the value on focus and drop leading zeros as typed.
  useEffect(() => {
    const isNumber = (t: EventTarget | null): t is HTMLInputElement => t instanceof HTMLInputElement && t.type === "number";
    const onFocus = (e: FocusEvent) => { if (isNumber(e.target)) e.target.select(); };
    const onInput = (e: Event) => {
      if (!isNumber(e.target)) return;
      const v = e.target.value;
      if (/^-?0\d/.test(v)) e.target.value = v.replace(/^(-?)0+(?=\d)/, "$1");
    };
    window.addEventListener("focusin", onFocus, true);
    window.addEventListener("input", onInput, true); // capture: runs before React reads the value
    return () => { window.removeEventListener("focusin", onFocus, true); window.removeEventListener("input", onInput, true); };
  }, []);

  // App icon badge = unread notifications (where the platform supports it).
  useEffect(() => {
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (!nav.setAppBadge || isProvider || locked) return;
    fetch("/api/notifications?unread=true").then((r) => (r.ok ? r.json() : null)).then((d: { unreadCount?: number } | null) => {
      if (!d) return;
      if (d.unreadCount) nav.setAppBadge?.(d.unreadCount).catch(() => {});
      else nav.clearAppBadge?.().catch(() => {});
    }).catch(() => {});
  }, [pathname, isProvider, locked]);

  async function logout() {
    // Forget this device's push subscription and offline data while the
    // session still exists, then end the session.
    await clearDeviceData();
    const response = await fetch("/api/auth/logout", { method: "POST" }).catch(() => null);
    if (!response?.ok) {
      // A failed sign-out must be visible: navigating anyway would just bounce
      // straight back to the dashboard on the still-valid cookie.
      toast.error("Sign-out failed. Check your connection and try again.");
      return;
    }
    router.replace("/login");
    router.refresh();
  }

  const sidebar = (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2.5 px-4 py-5">
        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-600 text-lg font-bold text-white">N</div>
        <div>
          <p className="text-sm font-bold text-white">Nypun HRMS</p>
          <p className="text-[10px] text-brand-200">{user.company}</p>
        </div>
      </div>
      <nav className="flex-1 space-y-1 overflow-y-auto px-2">
        {items.map((n) => {
          const active = n.href === activeHref;
          const index = items.indexOf(n);
          const heading = index === 0 || items[index - 1].group !== n.group;
          return (
            <div key={`${n.group}-${n.label}`}>
            {heading && !isProvider && <p className="px-3 pb-1 pt-3 text-[11px] font-semibold text-brand-200 first:pt-0">{n.group}</p>}
            <Link
              key={n.href}
              href={n.href}
              onClick={() => setOpen(false)}
              aria-current={active ? "page" : undefined}
              title={index < 9 ? `${n.label} (Alt+${index + 1})` : n.label}
              className={cn(
                "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition",
                active ? "bg-white/15 font-semibold text-white" : "text-brand-100 hover:bg-white/10"
              )}
            >
              <n.icon size={17} />
              {n.label}
            </Link>
            </div>
          );
        })}
      </nav>
      <div className="border-t border-white/10 p-3">
        {!isProvider && (
          <InstallButton className="mb-2 flex w-full items-center gap-2 rounded-lg bg-accent/20 px-3 py-2 text-xs font-medium text-amber-200 hover:bg-accent/30" />
        )}
        <div className="mb-2 px-1"><SyncStatus owner={user.email} dark /></div>
        <p className="px-3 text-xs font-medium text-white">{user.name}</p>
        <p className="px-3 text-[10px] text-brand-200">{user.role}</p>
        <Link
          href="/change-password"
          className="mt-2 flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-brand-100 hover:bg-white/10"
        >
          <KeyRound size={15} /> Change password
        </Link>
        {!isProvider && !locked && <PushToggle className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-brand-100 hover:bg-white/10 disabled:opacity-60" />}
        <button
          onClick={logout}
          className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-brand-100 hover:bg-white/10"
        >
          <LogOut size={15} /> Sign out
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-[100dvh]">
      <PwaRegister />
      {/* Desktop sidebar: stays in view while the page scrolls */}
      <aside className="sticky top-0 hidden h-[100dvh] w-60 shrink-0 flex-col bg-gradient-to-b from-brand-800 to-brand-900 md:flex">
        {sidebar}
      </aside>

      {/* Mobile menu (drawer) */}
      {open && <MobileDrawer onClose={() => setOpen(false)}>{sidebar}</MobileDrawer>}

      {/* min-w-0 lets wide tables scroll inside their cards instead of
          stretching the whole layout past the viewport on mobile. */}
      <div className="min-w-0 flex-1">
        <NetworkStatus />
        <header className="sticky top-0 z-30 flex items-center justify-between gap-2 border-b border-slate-200 bg-white/90 px-2 pb-1 pt-[calc(env(safe-area-inset-top)+0.25rem)] backdrop-blur md:hidden">
          <button type="button" aria-label="Open menu" aria-expanded={open} onClick={() => setOpen(true)} className="grid h-11 w-11 place-items-center rounded-lg hover:bg-slate-100">
            <Menu size={20} />
          </button>
          <p className="truncate text-sm font-bold text-brand-800">Nypun HRMS</p>
          <div className="flex items-center gap-1">
            <SyncStatus owner={user.email} />
            <button type="button" aria-label="Sign out" onClick={logout} className="grid h-11 w-11 place-items-center rounded-lg hover:bg-slate-100">
              <LogOut size={18} />
            </button>
          </div>
        </header>
        {/* Bottom padding keeps the last rows and buttons clear of the mobile
            bottom bar and of the floating AI launcher (mobile: above the bar;
            desktop: bottom-right corner). */}
        <main className={cn("mx-auto max-w-6xl p-4 md:p-6", showAssistant ? "pb-[calc(env(safe-area-inset-bottom)+8.5rem)] md:pb-24" : bottom.length > 0 && "pb-[calc(env(safe-area-inset-bottom)+5.5rem)] md:pb-6")}>{children}</main>
        {showAssistant && <AiAssistant role={user.role} />}
      </div>

      {/* Mobile bottom navigation */}
      {bottom.length > 0 && (
        <nav aria-label="Quick navigation" className="fixed inset-x-0 bottom-0 z-40 grid border-t border-slate-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden" style={{ gridTemplateColumns: `repeat(${bottom.length + 1}, minmax(0, 1fr))` }}>
          {bottom.map((n) => {
            const active = n.href === activeHref;
            return (
              <Link key={n.href} href={n.href} aria-current={active ? "page" : undefined} className={cn("flex min-h-[56px] flex-col items-center justify-center gap-0.5 text-[11px] font-medium", active ? "text-brand-700" : "text-slate-500")}>
                <n.icon size={20} />
                <span className="max-w-full truncate px-1">{n.label}</span>
              </Link>
            );
          })}
          <button type="button" onClick={() => setOpen(true)} className="flex min-h-[56px] flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-slate-500">
            <MoreHorizontal size={20} />
            More
          </button>
        </nav>
      )}
    </div>
  );
}
