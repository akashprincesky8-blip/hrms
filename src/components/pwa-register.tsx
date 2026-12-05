"use client";

import { useEffect } from "react";

/**
 * Registers the service worker that powers offline support + installability.
 * Renders nothing.
 */
export function PwaRegister() {
  useEffect(() => {
    if ("serviceWorker" in navigator && process.env.NODE_ENV === "production") {
      navigator.serviceWorker.register("/sw.js").catch(() => {
        /* registration failures are non-fatal */
      });
    }
  }, []);
  return null;
}
