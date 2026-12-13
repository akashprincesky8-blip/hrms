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
  applicationName: "Nypun HRMS",
  formatDetection: { telephone: false },
  icons: {
    icon: [
      { url: "/icons/favicon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180" }],
  },
  other: { "mobile-web-app-capable": "yes", "msapplication-TileColor": "#4338ca", "msapplication-TileImage": "/icons/icon-144.png" },
};

export const viewport: Viewport = {
  themeColor: "#4338ca",
  width: "device-width",
  initialScale: 1,
  // Lets the installed app draw under notches; padding comes from safe-area insets.
  viewportFit: "cover",
  // The virtual keyboard shrinks the layout instead of covering inputs.
  interactiveWidget: "resizes-content",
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
