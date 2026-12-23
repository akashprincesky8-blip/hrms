import type { DocumentType } from "@prisma/client";

// Type-only Prisma import: the documents page (a client component) uses
// these labels, and the Prisma runtime must stay out of the browser bundle.

/** DocumentType values with the label shown in the upload form and list. */
export const DOCUMENT_TYPE_LABELS: Record<DocumentType, string> = {
  OFFER_LETTER: "Offer letter",
  APPOINTMENT_LETTER: "Appointment letter",
  ID_PROOF: "ID proof",
  CERTIFICATE: "Certificate",
  CONTRACT: "Contract",
  OTHER: "Other",
};

export const DOCUMENT_TYPES = Object.keys(DOCUMENT_TYPE_LABELS) as DocumentType[];

export const EXPIRY_WARNING_DAYS = 30;
export type ExpiryStatus = "EXPIRED" | "EXPIRING" | null;

/**
 * Expired: the expiry date is before today. Expiring: today up to
 * EXPIRY_WARNING_DAYS ahead. Both dates are date-only (UTC midnight), with
 * `today` taken in the company's timezone.
 */
export function documentExpiryStatus(expiry: Date | null | undefined, today: Date): ExpiryStatus {
  if (!expiry) return null;
  const days = Math.round((expiry.getTime() - today.getTime()) / 86_400_000);
  if (days < 0) return "EXPIRED";
  return days <= EXPIRY_WARNING_DAYS ? "EXPIRING" : null;
}
