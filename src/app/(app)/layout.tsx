import { redirect } from "next/navigation";
import { getFreshSession } from "@/lib/auth";
import { AppShell } from "@/components/shell";
import { companyModules } from "@/lib/modules";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getFreshSession();
  if (!session) redirect("/login?expired=1");
  // Module switches are decided by the platform administrator, per organization.
  const modules = await companyModules(session.companyId);

  return (
    <AppShell
      user={{
        name: session.name,
        role: session.role,
        email: session.email,
        company: session.companyName || "Nypun HRMS",
        modules,
        mustChangePassword: !!session.mustChangePassword,
      }}
    >
      {children}
    </AppShell>
  );
}
