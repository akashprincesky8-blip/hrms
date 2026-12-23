/** Badge tone for a lifecycle status (see src/lib/lifecycle.ts). Client-safe. */
export type Tone = "slate" | "green" | "red" | "amber" | "brand" | "blue";

export function lifecycleTone(lifecycle: string): Tone {
  switch (lifecycle) {
    case "Live": return "green";
    case "Notice": case "Resigned": return "amber";
    case "Absconding": case "Terminated": return "red";
    case "Relieved": case "Retired": return "blue";
    default: return "slate";
  }
}

export const LIFECYCLE_OPTIONS = ["Live", "Notice", "Resigned", "Absconding", "Relieved", "Terminated", "Retired", "Left"] as const;
