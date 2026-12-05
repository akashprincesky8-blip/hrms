import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { AppShell } from "@/components/shell";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/login");

  return (
    <AppShell
      user={{
        name: session.name,
        role: session.role,
        email: session.email,
        company: "NupurHRMS",
      }}
    >
      {children}
    </AppShell>
  );
}
