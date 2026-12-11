import { redirect } from "next/navigation";
import { getPlatformAdmin } from "@/lib/platform-auth";
import PlatformConsole from "@/components/platform-console";
export const dynamic = "force-dynamic";
export default async function PlatformPage() {
  const admin = await getPlatformAdmin();
  if (!admin) redirect("/platform/login");
  return <PlatformConsole admin={{ name: admin.name, email: admin.email }} />;
}
