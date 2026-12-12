import type { Metadata, Viewport } from "next";

/**
 * The shared attendance terminal is its own installable app: keep it
 * full-screen, offline-tolerant and out of search engines.
 */
export const metadata: Metadata = {
  title: "Attendance Terminal — Nypun",
  manifest: "/attendance-app/manifest.webmanifest",
  robots: { index: false, follow: false },
  appleWebApp: { capable: true, title: "Attendance" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  themeColor: "#1e1b4b",
};

export default function AttendanceTerminalLayout({ children }: { children: React.ReactNode }) {
  return children;
}
