import type { EngagementTimelineEntry } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { formatSlotLabel } from "../lib/zoned-time";
import { candidacyStateLabel } from "./candidacy-labels";

/**
 * Derives timeline body copy shared by engagement ledgers and scout-room event
 * rows, giving identical facts one wording. The source is never hidden;
 * interest entries describe direction only. This label-only module stays
 * client-safe and imports no server modules.
 */
export function engagementEntryText(
  t: TFunction,
  entry: EngagementTimelineEntry,
  timeZone: string,
  locale: string,
): string {
  switch (entry.source) {
    case "transition":
      return t("engagements:timeline.transition", {
        state: candidacyStateLabel(t, entry.toState),
      });
    case "message":
      return t("engagements:timeline.message", { snippet: entry.snippet });
    case "interest": {
      if (entry.direction === "person_to_job") {
        if (entry.kind === "interested") return t("engagements:timeline.interest.youInterested");
        if (entry.kind === "withdrawn") return t("engagements:timeline.interest.youWithdrawn");
        return t("engagements:timeline.interest.youNotInterested");
      }
      // The employer's affirmative move is the proposal (`offered`); a
      // `job_to_person` × `interested` row from before that vocabulary is the
      // same move (the fold reads it as `offered`).
      if (entry.kind === "offered" || entry.kind === "interested") {
        return t("engagements:timeline.interest.themProposed");
      }
      if (entry.kind === "declined") return t("engagements:timeline.interest.themDeclined");
      return t("engagements:timeline.interest.themNotInterested");
    }
    case "slot": {
      const slot = formatSlotLabel(
        new Date(entry.startsAt),
        entry.endsAt === null ? null : new Date(entry.endsAt),
        timeZone,
        locale,
        t("profile:editor.period.rangeSeparator"),
      );
      if (entry.event === "proposed") return t("engagements:timeline.slotProposed", { slot });
      if (entry.event === "confirmed") return t("engagements:timeline.slotConfirmed", { slot });
      if (entry.event === "cancelled") {
        // The pair's cancellation row (product canon §3 8): who cancelled, in
        // this room's own words — you or the other party — and never why.
        return entry.cancelledBy === "candidate"
          ? t("engagements:timeline.slotCancelledByYou", { slot })
          : t("engagements:timeline.slotCancelledByThem", { slot });
      }
      return entry.response === "accepted"
        ? t("engagements:timeline.slotAccepted", { slot })
        : t("engagements:timeline.slotDeclined", { slot });
    }
  }
}

/**
 * The quote under a cancellation row: the candidate's own words about the
 * times that suit them, when they wrote any — material for the next
 * proposal, never a reason. Null for every other entry.
 */
export function engagementEntryNote(t: TFunction, entry: EngagementTimelineEntry): string | null {
  if (entry.source !== "slot" || entry.event !== "cancelled" || entry.availabilityNote === null) {
    return null;
  }
  return t("engagements:timeline.availabilityNote", { note: entry.availabilityNote });
}
