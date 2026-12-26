export type CanonicalStatusKind =
  | "idea"
  | "production"
  | "review"
  | "approved"
  | "blocked";

export type StatusShapeName =
  | "hollow-circle"
  | "half-circle"
  | "diamond"
  | "check"
  | "warning-triangle";

export function resolveCanonicalStatus(rawStatus: string): CanonicalStatusKind {
  switch (rawStatus) {
    case "idea":
    case "new":
    case "not_started":
    case "draft":
    case "unpaid":
    case "archived":
      return "idea";
    case "production":
    case "researching":
    case "scripting":
    case "recording":
    case "editing":
    case "in_progress":
    case "accepted":
    case "partial":
      return "production";
    case "review":
    case "reviewing":
    case "scheduled":
    case "pending":
    case "needs_info":
    case "ordered":
      return "review";
    case "approved":
    case "published":
    case "done":
    case "completed":
    case "paid":
    case "available":
    case "received":
      return "approved";
    case "blocked":
    case "changes_requested":
    case "declined":
    case "cancelled":
    case "rejected":
    case "void":
    case "returned":
      return "blocked";
    default:
      return "idea";
  }
}

export function getStatusShapeName(kind: CanonicalStatusKind): StatusShapeName {
  switch (kind) {
    case "idea":
      return "hollow-circle";
    case "production":
      return "half-circle";
    case "review":
      return "diamond";
    case "approved":
      return "check";
    case "blocked":
      return "warning-triangle";
  }
}
