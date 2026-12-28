export interface FourDateTimeline {
  acceptedDate?: string | null;
  shootDate?: string | null;
  editDate?: string | null;
  publishDate?: string | null;
}

export type TimelineWarningCode =
  | "shootBeforeAccepted"
  | "editBeforeShoot"
  | "publishBeforeEdit"
  | "publishBeforeShoot"
  | "publishBeforeAccepted";

/**
 * Checks whether the 4 key milestone dates appear out of chronological order.
 * Returns warning codes only (non-blocking guidance).
 */
export function getTimelineSequenceWarnings(
  dates: FourDateTimeline
): TimelineWarningCode[] {
  const accepted = dates.acceptedDate?.trim() || null;
  const shoot = dates.shootDate?.trim() || null;
  const edit = dates.editDate?.trim() || null;
  const publish = dates.publishDate?.trim() || null;

  const warnings: TimelineWarningCode[] = [];
  if (accepted && shoot && shoot < accepted) {
    warnings.push("shootBeforeAccepted");
  }
  if (shoot && edit && edit < shoot) {
    warnings.push("editBeforeShoot");
  }
  if (edit && publish && publish < edit) {
    warnings.push("publishBeforeEdit");
  } else if (shoot && publish && publish < shoot) {
    warnings.push("publishBeforeShoot");
  } else if (accepted && publish && publish < accepted) {
    warnings.push("publishBeforeAccepted");
  }
  return warnings;
}

export type MilestoneStageKey = "accepted" | "shoot" | "edit" | "publish";

/**
 * Picks the most relevant upcoming (or latest set) milestone date for compact row display.
 */
export function getCompactMilestoneSummary(
  dates: FourDateTimeline,
  todayBangkok: string
): { stage: MilestoneStageKey; date: string } | null {
  const ordered: Array<{ stage: MilestoneStageKey; date: string | null }> = [
    { stage: "accepted", date: dates.acceptedDate?.trim() || null },
    { stage: "shoot", date: dates.shootDate?.trim() || null },
    { stage: "edit", date: dates.editDate?.trim() || null },
    { stage: "publish", date: dates.publishDate?.trim() || null },
  ];

  for (const entry of ordered) {
    if (entry.date && entry.date >= todayBangkok) {
      return { stage: entry.stage, date: entry.date };
    }
  }
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const entry = ordered[i];
    if (entry.date) {
      return { stage: entry.stage, date: entry.date };
    }
  }
  return null;
}
