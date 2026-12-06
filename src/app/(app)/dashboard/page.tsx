"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Clock, Timer, CalendarX, UserX, Sparkles, PartyPopper, CheckCircle2 } from "lucide-react";
import { api } from "@/lib/client";
import { Card, StatCard, Badge, Spinner, statusTone } from "@/components/ui";
import { fmtTime, fmtMinutes, fmtDate } from "@/lib/utils";

interface DashboardData {
  today: { presentToday: number; lateToday: number; onLeaveToday: number; absentToday: number; isHolidayToday: boolean };
  otMonthHours: number;
  trend: { date: string; presentPct: number; late: number }[];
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
  announcements: { id: string; title: string; body: string; publishedAt: string }[];
  upcomingHoliday: { name: string; date: string } | null;
  role: string;
  name: string;
}

export default function DashboardPage() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<DashboardData>("/api/dashboard").then(setData).catch((e) => setError(e.message));
  }, []);

  if (error) return <p className="text-sm text-red-600">{error}</p>;
  if (!data) return <Spinner />;

  const maxLate = Math.max(1, ...data.trend.map((t) => t.late));

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-slate-800">Welcome back, {data.name.split(" ")[0]}</h1>
        <p className="text-sm text-slate-500">Here is your workforce snapshot for today.</p>
      </div>

      {/* My today */}
      <Card title="My attendance today" subtitle={data.myToday?.shiftType ? `Shift: ${data.myToday.shiftType.name}` : undefined}>
        {data.myToday?.checkInAt ? (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <Badge tone={statusTone(data.myToday.status)}>{data.myToday.status}</Badge>
            <span className="text-slate-600">
              In: <b>{fmtTime(data.myToday.checkInAt)}</b>
              {data.myToday.lateMinutes > 0 && <span className="ml-1 text-red-600">(+{data.myToday.lateMinutes}m late)</span>}
            </span>
            <span className="text-slate-600">
              Out: <b>{fmtTime(data.myToday.checkOutAt)}</b>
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
      </Card>

      {/* Stats */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Present today" value={data.today.presentToday} tone="green" hint="incl. late & half-day" />
        <StatCard label="Late arrivals" value={data.today.lateToday} tone="amber" hint="grace period applied" />
        <StatCard label="On leave" value={data.today.onLeaveToday} tone="brand" />
        <StatCard label="Absent" value={data.today.absentToday} tone="red" />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Trend chart */}
        <Card title="Attendance trend — last 14 days" subtitle="Bars: late arrivals · Line area: present %">
          <div className="flex h-40 items-end gap-1.5">
            {data.trend.map((t) => (
              <div key={t.date} className="group relative flex flex-1 flex-col items-center gap-1">
                <div
                  className="w-full rounded-t bg-amber-400/80"
                  style={{ height: `${(t.late / maxLate) * 80}px` }}
                  title={`${t.late} late`}
                />
                <div className="w-full rounded-b bg-brand-500" style={{ height: `${(t.presentPct / 100) * 60}px` }} title={`${t.presentPct}% present`} />
                <span className="text-[9px] text-slate-400">{t.date}</span>
              </div>
            ))}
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

          {data.role !== "EMPLOYEE" && (
            <Card title="Pending approvals">
              <Link href="/leave" className="flex items-center gap-3">
                <span className="rounded-xl bg-amber-50 p-3 text-amber-600"><CheckCircle2 size={22} /></span>
                <div>
                  <p className="text-2xl font-bold text-slate-800">{data.pendingApprovals}</p>
                  <p className="text-xs text-slate-500">leave, regularization & OT requests — review now →</p>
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
