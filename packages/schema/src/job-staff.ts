import { z } from "zod";
import { writtenBy } from "./text-author";

/**
 * A job can have several owners. They receive decisions, while interviewers
 * provide availability. Assignments guide routing and grant no permissions.
 *
 * As with `ORG_MEMBER_ROLES`, the database uses text with a CHECK constraint.
 * Zod validates the role at each boundary.
 */

/** Never rename a staff role. */
export const JOB_STAFF_ROLES = ["owner", "interviewer"] as const;

export const jobStaffRoleSchema = z
  .enum(JOB_STAFF_ROLES)
  .describe(
    'Per-job staff role: "owner" (where this job\'s decisions land, plural) or ' +
      '"interviewer" (the availability-matching target).',
  );
export type JobStaffRole = z.infer<typeof jobStaffRoleSchema>;

/** Rejects the same person listed twice WITHIN one role array (cross-role overlap is allowed). */
const noDuplicates = (ids: readonly string[]) => new Set(ids).size === ids.length;

/**
 * `saveJobPeople`'s input gate (strict; unknown keys rejected). Owners are nonempty (the mock's guard: a job
 * always has at least one owner); interviewers may be empty. Duplicates are rejected within each array only:
 * the same person may hold both roles.
 */
export const saveJobPeopleInputSchema = z
  .strictObject({
    owners: z
      .array(z.uuid())
      .min(1)
      .refine(noDuplicates, { message: "duplicate person in owners" })
      .describe("Owner person ids — nonempty; where this job's decisions land."),
    interviewers: z
      .array(z.uuid())
      .refine(noDuplicates, { message: "duplicate person in interviewers" })
      .describe("Interviewer person ids — may be empty; the slot-matching target."),
  })
  .describe(
    "Whole-replace input for a job's staff assignments (strict; unknown keys rejected). " +
      "Duplicate rejection is within each array; the same person may hold both roles.",
  );
export type SaveJobPeopleInput = z.input<typeof saveJobPeopleInputSchema>;

/** One assigned person as read back: id + display name (UI/read-model ready). */
const jobStaffPersonSchema = z.strictObject({
  personId: z
    .uuid()
    .describe("ID of this owner or interviewer. Use it to identify the staff member."),
  name: writtenBy("company", z.string()),
});
export type JobStaffPerson = z.infer<typeof jobStaffPersonSchema>;

/**
 * Canonical per-job staff as `getJobPeople` returns it (strict). Arrays are
 * ordered by person name ascending (deterministic; ordering carries no
 * meaning). The zero-assignment shape `{ owners: [], interviewers: [] }` is
 * also what an invisible job returns — a read needs no existence oracle.
 */
export const jobPeopleSchema = z
  .strictObject({
    owners: z.array(jobStaffPersonSchema).describe("Owners — name-ordered."),
    interviewers: z.array(jobStaffPersonSchema).describe("Interviewers — name-ordered."),
  })
  .describe(
    "Owners receive decisions about the job. Interviewers supply availability for scheduling. Assignment alone grants no permissions.",
  );
export type JobPeople = z.infer<typeof jobPeopleSchema>;
