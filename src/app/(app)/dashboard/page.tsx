"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Timer, Sparkles, PartyPopper, CheckCircle2, Bell, Check } from "lucide-react";
import { api, patch } from "@/lib/client";
import { Card, StatCard, Badge, Spinner, statusTone } from "@/components/ui";
import { fmtTime, fmtMinutes, fmtDate, fmtInstantDate } from "@/lib/utils";

interface DashboardData {
  timezone?: string;
  today: { presentToday: number; lateToday: number; onLeaveToday: number; absentToday: number; notStartedToday?: number; isHolidayToday: boolean };
  otMonthHours: number;
  trend: { date: string; presentPct: number; late: number; present: number; total: number }[];
  myToday: {
    checkInAt: string | null;
    checkOutAt: string | null;
    status: string;
    lateMinutes: number;
    workedMinutes: number;
    otMinutes: number;
    shiftType: { name: string } | null;
  } | null;
  pendingApprovals: number;
  /** Whose figures the KPI cards show: the company, the manager's team, or the viewer alone. */
  teamScope?: "company" | "team" | "self";
  announcements: { id: string; title: string; body: string; publishedAt: string }[];
  notifications: { id: string; title: string; body: string | null; link: string | null; createdAt: string }[];
  upcomingHoliday: { name: string; date: string } | null;
  role: string;
  name: string;
  hasEmployee?: boolean;
  company?: string | null;
}

export default function DashboardPage() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<DashboardData>("/api/dashboard").then(setData).catch((e) => setError(e.message));
  }, []);

  async function markRead(id?: string) {
    try {
      await patch("/api/notifications", id ? { id } : { all: true });
      setData((d) => (d ? { ...d, notifications: id ? d.notifications.filter((n) => n.id !== id) : [] } : d));
    } catch {
      // Leave the list untouched on failure; the next load reconciles.
    }
  }

  if (error) return <p className="text-sm text-red-600">{error}</p>;
  if (!data) return <Spinner />;

  const maxTotal = Math.max(1, ...data.trend.map((t) => t.total));
  // Without an employee record the session name is the login email: greet the role instead.
  const greeting = data.name.includes("@") ? (data.role === "ADMIN" ? "Administrator" : data.company || "there") : data.name.split(" ")[0];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-slate-800">Welcome back, {greeting}</h1>
        <p className="text-sm text-slate-500">
          {data.teamScope === "team" ? "Here is your team's snapshot for today." : data.teamScope === "self" ? "Here is your snapshot for today." : "Here is your workforce snapshot for today."}
        </p>
      </div>

      {/* My today (only for logins that are employees) */}
      {data.hasEmployee !== false && <Card title="My attendance today" subtitle={data.myToday?.shiftType ? `Shift: ${data.myToday.shiftType.name}` : undefined}>
        {data.myToday?.checkInAt ? (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <Badge tone={statusTone(data.myToday.status)}>{data.myToday.status}</Badge>
            <span className="text-slate-600">
              In: <b>{fmtTime(data.myToday.checkInAt, data.timezone)}</b>
              {data.myToday.lateMinutes > 0 && <span className="ml-1 text-red-600">(+{data.myToday.lateMinutes}m late)</span>}
            </span>
            <span className="text-slate-600">
              Out: <b>{fmtTime(data.myToday.checkOutAt, data.timezone)}</b>
            </span>
            {data.myToday.checkOutAt && (
              <>
                <span className="text-slate-600">Worked: <b>{fmtMinutes(data.myToday.workedMinutes)}</b></span>
                {data.myToday.otMinutes > 0 && (
                  <span className="text-emerald-700">OT: <b>{fmtMinutes(data.myToday.otMinutes)}</b></span>
                )}
              </>
            )}
          </div>
        ) : (
          <p className="text-sm text-slate-500">
            No punch yet today — go to <Link href="/attendance" className="font-medium text-brand-600 hover:underline">Attendance</Link> to check in.
          </p>
        )}
      </Card>}

      {/* Stats */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Present today" value={data.today.presentToday} tone="green" hint="incl. late & half-day" />
        <StatCard label="Late arrivals" value={data.today.lateToday} tone="amber" hint="grace period applied" />
        <StatCard label="On leave" value={data.today.onLeaveToday} tone="brand" />
        <StatCard label="Absent" value={data.today.absentToday} tone="red" hint={data.today.notStartedToday ? `${data.today.notStartedToday} yet to arrive (shift not started)` : "shift started, no punch"} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Trend chart */}
        <Card title="Attendance trend — last 14 days" subtitle="Employees present each day, split into on-time and late arrivals">
          <div className="mb-2 flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
            <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-brand-500" /> On time</span>
            <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-amber-400" /> Late</span>
            <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-slate-200" /> Week-off / no data</span>
          </div>
          <div className="flex h-40 items-end gap-1.5" role="img" aria-label="Daily attendance for the last 14 days">
            {data.trend.map((t) => {
              const onTime = Math.max(0, t.present - t.late);
              const title = t.total ? `${t.date}: ${t.present}/${t.total} present (${t.presentPct}%), ${t.late} late` : `${t.date}: no attendance recorded`;
              return (
                <div key={t.date} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1" title={title}>
                  {t.total > 0 && <span className="hidden text-[9px] font-medium text-slate-500 sm:block">{t.presentPct}%</span>}
                  {t.total > 0 ? (
                    <div className="flex w-full flex-col overflow-hidden rounded-t" style={{ height: `${(t.present / maxTotal) * 120}px` }}>
                      <div className="w-full bg-amber-400" style={{ flexGrow: t.late }} />
                      <div className="w-full bg-brand-500" style={{ flexGrow: onTime }} />
                    </div>
                  ) : (
                    <div className="h-1 w-full rounded bg-slate-200" />
                  )}
                  {/* Date labels only where 14 bars have room; bars stay usable on phones. */}
                  <span className="hidden text-[10px] text-slate-500 min-[480px]:block">{t.date}</span>
                </div>
              );
            })}
          </div>
        </Card>

        {/* Quick facts */}
        <div className="space-y-4">
          <Card title="Overtime this month">
            <div className="flex items-center gap-3">
              <span className="rounded-xl bg-emerald-50 p-3 text-emerald-600"><Timer size={22} /></span>
              <div>
                <p className="text-2xl font-bold text-slate-800">{data.otMonthHours}h</p>
                <p className="text-xs text-slate-500">auto-detected + approved, ready for payroll</p>
              </div>
            </div>
          </Card>

          {["ADMIN", "HR", "MANAGER"].includes(data.role) && (
            <Card title="Pending approvals" subtitle={data.role === "MANAGER" ? "From your team" : undefined}>
              <Link href="/leave" className="flex items-center gap-3">
                <span className="rounded-xl bg-amber-50 p-3 text-amber-600"><CheckCircle2 size={22} /></span>
                <div>
                  <p className="text-2xl font-bold text-slate-800">{data.pendingApprovals}</p>
                  <p className="text-xs text-slate-500">{data.role === "MANAGER" ? "leave, overtime & extra-hours requests" : "leave, regularization, late-mark & OT requests"} — review now →</p>
                </div>
              </Link>
            </Card>
          )}

          {data.upcomingHoliday && (
            <Card title="Next holiday">
              <div className="flex items-center gap-3">
                <span className="rounded-xl bg-brand-50 p-3 text-brand-600"><PartyPopper size={22} /></span>
                <div>
                  <p className="font-semibold text-slate-800">{data.upcomingHoliday.name}</p>
                  <p className="text-xs text-slate-500">{fmtDate(data.upcomingHoliday.date)}</p>
                </div>
              </div>
            </Card>
          )}
        </div>
      </div>

      {/* Notifications */}
      {data.notifications?.length > 0 && (
        <Card title="Notifications" subtitle={`${data.notifications.length} unread`}>
          <div className="space-y-3">
            {data.notifications.map((n) => (
              <div key={n.id} className="flex items-start gap-3 rounded-lg bg-slate-50 p-3">
                <Bell size={16} className="mt-0.5 shrink-0 text-brand-600" />
                <div className="min-w-0 flex-1">
                  {n.link ? (
                    <Link href={n.link} onClick={() => markRead(n.id)} className="text-sm font-medium text-slate-800 hover:underline">{n.title}</Link>
                  ) : (
                    <p className="text-sm font-medium text-slate-800">{n.title}</p>
                  )}
                  {n.body && <p className="text-xs text-slate-500">{n.body}</p>}
                  <p className="text-[11px] text-slate-500">{fmtInstantDate(n.createdAt)}</p>
                </div>
                <button type="button" onClick={() => markRead(n.id)} className="btn-secondary shrink-0 !px-2 !py-1" title="Mark read">
                  <Check size={13} />
                </button>
              </div>
            ))}
            <button type="button" onClick={() => markRead()} className="text-xs font-medium text-brand-600 hover:underline">
              Mark all read
            </button>
          </div>
        </Card>
      )}

      {/* Announcements */}
      {data.announcements.length > 0 && (
        <Card title="Announcements">
          <div className="space-y-3">
            {data.announcements.map((a) => (
              <div key={a.id} className="flex gap-3 rounded-lg bg-slate-50 p-3">
                <Sparkles size={16} className="mt-0.5 shrink-0 text-accent" />
                <div>
                  <p className="text-sm font-medium text-slate-800">{a.title}</p>
                  <p className="text-xs text-slate-500">{a.body}</p>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
