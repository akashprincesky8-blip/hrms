import { redirect } from "next/navigation";
import { getFreshSession } from "@/lib/auth";
import { AppShell } from "@/components/shell";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getFreshSession();
  if (!session) redirect("/login");

  return (
    <AppShell
      user={{
        name: session.name,
        role: session.role,
        email: session.email,
        company: session.companyName || "Nypun HRMS",
      }}
    >
      {children}
    </AppShell>
  );
}
