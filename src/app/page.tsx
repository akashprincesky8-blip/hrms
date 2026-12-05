import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import LoginForm from "@/components/login-form";

export default async function Home() {
  const session = await getSession();
  if (session) redirect("/dashboard");
  // Unauthenticated visitors see the sign-in screen directly (HTTP 200).
  return <LoginForm />;
}
