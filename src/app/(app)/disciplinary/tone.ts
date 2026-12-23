export type Tone = "slate" | "green" | "red" | "amber" | "brand" | "blue";

export function statusTone(status: string): Tone {
  switch (status) {
    case "OPEN": return "brand";
    case "SHOW_CAUSE":
    case "ENQUIRY": return "blue";
    case "DECISION_PENDING":
    case "APPEALED": return "amber";
    case "DECIDED": return "red";
    case "CLOSED": return "green";
    default: return "slate";
  }
}
