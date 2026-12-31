import { getDb, savePersonName } from "@matchwire/db";
import { personDisplayNameSchema } from "@matchwire/schema";
import { ZodError } from "zod";

/**
 * Server-side account-tab data access for the company-staff realm
 * (ADR-0077): the staff member's OWN display name (ADR-0188), one free-form
 * string. `personId` always comes from the staff session, never the form. The
 * candidate realm has no counterpart on purpose — a candidate's name is
 * profile material and is edited on `/profile` only.
 */

export type StaffSaveNameResult =
  | { ok: true; name: string }
  | { refused: "invalid_name" | "not_found" };

/**
 * Write the staff member's display name through the ONE profile choke
 * (`savePersonName`): `persons.name` and the person's `resume.basics.name`
 * move together, so the next profile save cannot roll the name back. A
 * blank or over-ceiling name is the typed refusal; the web layer syncs the
 * auth bookkeeping name afterwards.
 */
export async function savePersonNameForStaff(input: {
  personId: string;
  name: string;
}): Promise<StaffSaveNameResult> {
  const parsed = personDisplayNameSchema.safeParse(input.name);
  if (!parsed.success) return { refused: "invalid_name" };
  try {
    const saved = await savePersonName(getDb(), { personId: input.personId, name: parsed.data });
    return { ok: true, name: saved.name };
  } catch (error) {
    // The choke re-parses the name; by now only the missing person remains.
    if (error instanceof ZodError) return { refused: "invalid_name" };
    if (error instanceof RangeError) return { refused: "not_found" };
    throw error;
  }
}
