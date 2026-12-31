import type { JobBriefCriteriaPayload, JobFitReportPayload } from "@matchwire/schema";

/**
 * The find world's criteria inspection DATA: the eight criteria derived from
 * the find job's brief and the stored fit report of its main person against
 * them, so the candidate room and the job-room panel draw the ready criteria
 * list (band, eight rows, a source text handle per row, the basis line) instead of
 * the pending sentence. The staff world's pairs carry no report, so its three
 * faces keep drawing pending.
 *
 * Data only, type imports only. The seeder in `vrt-seed.ts` writes both
 * payloads through their owning modules, which parse them — a malformed table
 * fails at setup, never as a pending baseline.
 *
 * Short labels and a maximum-length condition exercise single and wrapped rows.
 */

/**
 * One fixed instant for the report. Noon in Japan is the same calendar day in
 * UTC, so the basis line prints 2026/01/20 whether the server or the browser
 * formats it.
 */
// clock-free: fixed generation instant — the basis line prints it with the year.
export const VRT_FIND_FIT_GENERATED_AT = "2026-01-20T12:00:00+09:00";

/** The find job's seeded `job_briefs` version, which both rows name. */
export const VRT_FIND_FIT_BRIEF_VERSION = 1;

export const VRT_FIND_CRITERIA_PAYLOAD: JobBriefCriteriaPayload = {
  criteria: [
    { id: "c1", kind: "meet", text: "English" },
    { id: "c2", kind: "meet", text: "Infrastructure design" },
    { id: "c3", kind: "meet", text: "Leads incident and capacity planning" },
    { id: "c4", kind: "meet", text: "Can explain design decisions" },
    {
      id: "c5",
      kind: "meet",
      text: "Can write design documents in English and discuss them with international teams",
    },
    { id: "c6", kind: "decline", text: "Cannot join any night or weekend incident rotation" },
    { id: "c7", kind: "meet", text: "Can lead the search platform redesign" },
    {
      id: "c8",
      kind: "decline",
      text: "Decline if a person with no operations experience insists on design work alone and rules out incident response, prevention and capacity planning. Ask about willingness to learn operations in a review.",
    },
  ],
};

/**
 * Three supports, two against, three unknown — so the fold reads `weak` and
 * the band shows “3 supporting, 5 to confirm”. Evidence sentences name neither the
 * person nor an employer: the report is stored at the `anonymous` stage, the
 * only stage the pair (no application, no consent) is read at.
 */
export const VRT_FIND_FIT_PAYLOAD: JobFitReportPayload = {
  briefVersion: VRT_FIND_FIT_BRIEF_VERSION,
  profileVersion: null,
  disclosureLevel: "anonymous",
  judgments: [
    { criterionId: "c1", verdict: "unknown", evidence: null },
    {
      criterionId: "c2",
      verdict: "supports",
      evidence: {
        text: "The profile summary mentions seven years designing and operating search infrastructure.",
      },
    },
    {
      criterionId: "c3",
      verdict: "supports",
      evidence: {
        text: "The work history describes improving incident procedures and revisiting capacity plans.",
      },
    },
    { criterionId: "c4", verdict: "unknown", evidence: null },
    {
      criterionId: "c5",
      verdict: "against",
      evidence: {
        text: "The profile lists only Japanese and mentions no professional experience in English.",
      },
    },
    { criterionId: "c6", verdict: "unknown", evidence: null },
    {
      criterionId: "c7",
      verdict: "supports",
      evidence: { text: "The work history describes a search platform redesign." },
    },
    {
      criterionId: "c8",
      verdict: "against",
      evidence: {
        text: "The summary emphasizes design decisions and lists years in operations. It leaves open whether the person handled incidents or wrote procedures. The work history suggests a preference for design.",
      },
    },
  ],
  reading: "weak",
};
