import type { Metadata, Viewport } from "next";
import "./globals.css";
import { ToastHost } from "@/components/ui";

export const metadata: Metadata = {
  title: "Nypun HRMS — Modern HR Platform",
  description:
    "Nypun HRMS is a modern, installable HRMS for every industry: attendance with geo punch-in, manufacturing-grade overtime and late-arrival engines, shifts, leave, payroll and more.",
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "Nypun HRMS",
  },
  icons: {
    icon: "/icons/icon-192.png",
    apple: "/icons/icon-192.png",
  },
};

export const viewport: Viewport = {
  themeColor: "#4338ca",
  width: "device-width",
  initialScale: 1,
  // No maximumScale: pinch-zoom must stay available (WCAG 1.4.4).
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <ToastHost />
      </body>
    </html>
  );
}
