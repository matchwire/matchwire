import type { TransitionCandidacyDeclineInput } from "@matchwire/db";
import { matchDeclineReasonKindSchema } from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * The reasoned-decline form fields, read the same way by every web host of
 * the employer's decline — the pipeline page and the agreed-terms chat
 * (D-069) — so the three reasons' rules never split in two.
 */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** True ⇔ any decline field carries a non-empty value (stray on a non-declining move). */
export function hasStrayDeclineFields(form: FormData): boolean {
  return ["declineKind", "declineNote", "declineResumeAt"].some((key) => {
    const value = form.get(key);
    return typeof value === "string" && value !== "";
  });
}

/**
 * Parse and enforce the reasoned-decline fields of ONE declining submission: reason kind
 * mandatory, note mandatory for `company_unfit`,
 * resume date mandatory (and exclusive) for `timing_not_now`. Refusals carry
 * the same labels the /org/decisions boundary surfaces; the choke re-validates
 * as the backstop.
 */
export function declineReasonFrom(
  form: FormData,
  t: TFunction,
): { decline: TransitionCandidacyDeclineInput } | { error: string } {
  const kindRaw = form.get("declineKind");
  if (typeof kindRaw !== "string" || kindRaw === "") {
    return { error: t("staffDecisions:declineReason.required") };
  }
  const kind = matchDeclineReasonKindSchema.safeParse(kindRaw);
  if (!kind.success) {
    return { error: t("common:error.invalidSubmission") };
  }
  const noteRaw = form.get("declineNote");
  const note = typeof noteRaw === "string" ? noteRaw.trim() : "";
  if (kind.data === "company_unfit" && note === "") {
    return { error: t("staffDecisions:declineReason.noteRequired") };
  }
  const resumeAtRaw = form.get("declineResumeAt");
  const resumeAtValue = typeof resumeAtRaw === "string" ? resumeAtRaw : "";
  if (kind.data === "timing_not_now") {
    if (!DATE_PATTERN.test(resumeAtValue) || Number.isNaN(new Date(resumeAtValue).getTime())) {
      return { error: t("staffDecisions:declineReason.resumeAtRequired") };
    }
  } else if (resumeAtValue !== "") {
    return { error: t("common:error.invalidSubmission") };
  }
  return {
    decline: {
      kind: kind.data,
      ...(note !== "" && { note }),
      ...(kind.data === "timing_not_now" && { resumeAt: new Date(resumeAtValue) }),
    },
  };
}
