import { interviewSlotContactWriteSchema, type JobContact } from "@matchwire/schema";

/**
 * The proposal forms' second row (ADR-0217, D-044): three optional fields
 * assembled into ONE `JobContact` — trimmed, empty fields dropped, all three
 * empty = no contact stated (the posting's contact resolves). The web tier
 * validates here with zero writes and names the refusal in the reader's
 * words; the choke's typed refusal stays the backstop.
 */
export type InterviewSlotContactFormResult =
  | { contact: JobContact | undefined }
  | { error: "contactChannelRequired" | "contactInvalid" };

export const INTERVIEW_SLOT_CONTACT_FIELDS = {
  phone: "contactPhone",
  email: "contactEmail",
  note: "contactNote",
} as const;

export function interviewSlotContactFromForm(form: FormData): InterviewSlotContactFormResult {
  const read = (name: string): string | undefined => {
    const value = form.get(name);
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  };
  const phone = read(INTERVIEW_SLOT_CONTACT_FIELDS.phone);
  const email = read(INTERVIEW_SLOT_CONTACT_FIELDS.email);
  const note = read(INTERVIEW_SLOT_CONTACT_FIELDS.note);
  const hasNoStatedContact = phone === undefined && email === undefined && note === undefined;
  if (hasNoStatedContact) {
    return { contact: undefined };
  }
  const parsed = interviewSlotContactWriteSchema.safeParse({
    ...(phone !== undefined && { phone }),
    ...(email !== undefined && { email }),
    ...(note !== undefined && { note }),
  });
  if (parsed.success) return { contact: parsed.data };
  // A note alone names nobody reachable — its own sentence; everything else
  // (a malformed value, an over-ceiling string) is "check the format".
  const channelRequired = parsed.error.issues.some(
    (issue) =>
      (issue as { params?: { requiredChannel?: boolean } }).params?.requiredChannel === true,
  );
  return { error: channelRequired ? "contactChannelRequired" : "contactInvalid" };
}
