"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  MapPin, Wallet, Files, MessagesSquare,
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
  Menu,
  X,
  Download,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { PwaRegister } from "./pwa-register";
import { toast } from "./ui";
import dynamic from "next/dynamic";

// Floating AI widget: load after first paint so it stays off the critical
// bundle every page pays for.
const AiAssistant = dynamic(() => import("./ai-assistant").then((m) => m.AiAssistant), { ssr: false });

export interface SessionUser {
  name: string;
  role: string;
  email: string;
  company: string;
  /** Modules the platform administrator enabled for this organization. */
  modules?: { contractors?: boolean };
}

const NAV = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { href: "/attendance", label: "Attendance", icon: Clock, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { href: "/field", label: "Sites & gate passes", icon: MapPin, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { href: "/finance", label: "Expenses & advances", icon: Wallet, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { href: "/documents", label: "Documents", icon: Files, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { href: "/tasks", label: "HR & Admin tasks", icon: MessagesSquare, roles: ["ADMIN", "HR"] },
  { href: "/overtime", label: "Overtime", icon: Timer, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { href: "/shifts", label: "Shifts", icon: CalendarRange, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { href: "/leave", label: "Leave", icon: CalendarDays, roles: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] },
  { href: "/payroll", label: "Payroll", icon: Banknote, roles: ["ADMIN", "HR"] },
  { href: "/invoices", label: "Invoices & Tally", icon: Receipt, roles: ["ADMIN", "HR", "MANAGER"] },
  { href: "/employees", label: "Employees", icon: Users, roles: ["ADMIN", "HR", "MANAGER"] },
  // Only shown when the platform administrator enabled the labour module for
  // this organization; organizations without labour providers never see it.
  { href: "/contractors", label: "Contractors", icon: Users, roles: ["ADMIN", "HR"], module: "contractors" as const },
  // Labour-provider portal: its own, single entry.
  { href: "/supplier", label: "My workers", icon: Users, roles: ["CONTRACTOR"], providerHome: true },
  { href: "/settlements", label: "Exit & settlement", icon: Files, roles: ["ADMIN", "HR"] },
  { href: "/compensation", label: "Pay policies", icon: Banknote, roles: ["ADMIN", "HR"] },
  { href: "/reports", label: "Reports", icon: FileBarChart, roles: ["ADMIN", "HR", "MANAGER"] },
  { href: "/settings", label: "Settings", icon: Settings, roles: ["ADMIN", "HR"] },
];

type BeforeInstallPromptEvent = Event & { prompt: () => Promise<void> };

export function AppShell({ user, children }: { user: SessionUser; children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [installEvt, setInstallEvt] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    const handler = (e: Event) => {
      e.preventDefault();
      setInstallEvt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", handler);
    return () => window.removeEventListener("beforeinstallprompt", handler);
  }, []);

  async function logout() {
    // A failed sign-out must be visible: navigating anyway would just bounce
    // straight back to the dashboard on the still-valid cookie.
    const response = await fetch("/api/auth/logout", { method: "POST" }).catch(() => null);
    if (!response?.ok) {
      toast.error("Sign-out failed. Check your connection and try again.");
      return;
    }
    navigator.serviceWorker?.controller?.postMessage({ type: "PURGE_PRIVATE_DATA" });
    if ("caches" in window) await caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key))));
    router.replace("/login");
    router.refresh();
  }

  const items = NAV.filter((n) => n.roles.includes(user.role) && (!("module" in n && n.module) || user.modules?.contractors));
  const isProvider = user.role === "CONTRACTOR";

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
          const active = pathname.startsWith(n.href);
          return (
            <Link
              key={n.href}
              href={n.href}
              onClick={() => setOpen(false)}
              className={cn(
                "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition",
                active ? "bg-white/15 font-semibold text-white" : "text-brand-100 hover:bg-white/10"
              )}
            >
              <n.icon size={17} />
              {n.label}
            </Link>
          );
        })}
      </nav>
      <div className="border-t border-white/10 p-3">
        {!isProvider && installEvt && (
          <button
            onClick={() => installEvt.prompt()}
            className="mb-2 flex w-full items-center gap-2 rounded-lg bg-accent/20 px-3 py-2 text-xs font-medium text-amber-200 hover:bg-accent/30"
          >
            <Download size={14} /> Install app (PWA)
          </button>
        )}
        <p className="px-3 text-xs font-medium text-white">{user.name}</p>
        <p className="px-3 text-[10px] text-brand-200">{user.role}</p>
        <button
          onClick={logout}
          className="mt-2 flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-brand-100 hover:bg-white/10"
        >
          <LogOut size={15} /> Sign out
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen">
      <PwaRegister />
      {/* Desktop sidebar */}
      <aside className="hidden w-60 flex-col bg-gradient-to-b from-brand-800 to-brand-900 md:flex">
        {sidebar}
      </aside>

      {/* Mobile sidebar */}
      {open && (
        <div className="fixed inset-0 z-40 md:hidden">
          <div className="absolute inset-0 bg-slate-900/60" onClick={() => setOpen(false)} />
          <aside className="absolute left-0 top-0 h-full w-64 bg-gradient-to-b from-brand-800 to-brand-900">
            <button type="button" aria-label="Close menu" className="absolute right-3 top-4 text-white/70" onClick={() => setOpen(false)}>
              <X size={18} />
            </button>
            {sidebar}
          </aside>
        </div>
      )}

      {/* min-w-0 lets wide tables scroll inside their cards instead of
          stretching the whole layout past the viewport on mobile. */}
      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-30 flex items-center justify-between border-b border-slate-200 bg-white/90 px-4 py-3 backdrop-blur md:hidden">
          <button type="button" aria-label="Open menu" aria-expanded={open} onClick={() => setOpen(true)} className="rounded p-1 hover:bg-slate-100">
            <Menu size={20} />
          </button>
          <p className="text-sm font-bold text-brand-800">Nypun HRMS</p>
          <button type="button" aria-label="Sign out" onClick={logout} className="rounded p-1 hover:bg-slate-100">
            <LogOut size={18} />
          </button>
        </header>
        <main className="mx-auto max-w-6xl p-4 md:p-6">{children}</main>
        <AiAssistant role={user.role} />
      </div>
    </div>
  );
}
