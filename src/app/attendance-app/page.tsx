import { getPunchSession } from "@/lib/auth";
import AttendanceTerminal from "@/components/attendance-terminal";

/**
 * `/attendance-app` is the shared terminal. It loads with or without a session:
 * with a punch-only PIN session it goes straight to the punch card, and without
 * one it asks for the next employee's code and PIN.
 */
export default async function AttendanceTerminalPage() {
  const session = await getPunchSession({ terminalPage: true });
  return (
    <AttendanceTerminal
      initialSession={
        session
          ? { name: session.name, employeeId: session.employeeId, employeeCode: session.employeeCode, loginMethod: session.loginMethod }
          : null
      }
    />
  );
}
