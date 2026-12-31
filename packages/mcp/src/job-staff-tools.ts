import { getJobPeople } from "@matchwire/db";
import { jobPeopleSchema } from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import { requireVisibleJobPosting } from "./job-posting-tools";
import { defineTool, NO_SUBJECT } from "./tool";

/**
 * Job-staff MCP tools expose read-only per-job people assignments (owners and interviewers)
 * over the same `@matchwire/db` choke point (`getJobPeople`,
 * ADR-0101) as the web surfaces — nothing here touches `job_staff_assignments` directly.
 *
 * - Assignment writes remain web-only; the `staff` scope category is read-only by construction, like
 *   `analytics`.
 * - The table is a routing hint, never a permission: decide-time capability checks stay the final wall. The
 *   description says so, so an agent never treats the answer as authorization.
 * - Visibility resolves through the posting read path first: the choke point's zero-assignment shape is deliberately ambiguous (empty vs invisible job), so an invisible job refuses with the byte-identical `not_found` message instead — no existence oracle, and empty means genuinely unassigned.
 */

export const getJobPeopleTool = defineTool({
  kind: "read",
  name: "get_job_people",
  scope: "staff",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get a job's people",
  description:
    "Read who is on a job: the owners (where this job's decisions land) and the interviewers " +
    "(whose availability interview scheduling matches against), each with a display name. Use it " +
    "to answer whose turn it is and where to route a question or a decision. This is a " +
    "routing hint, never a permission: holding a role here grants nothing by itself. " +
    "Assignments are edited on the web, not through this server.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    people: jobPeopleSchema,
  },
  async handler({ jobId }, ctx) {
    // Visibility first (same read path + message as get_job_posting): the
    // choke point's empty shape is deliberately ambiguous (unassigned vs
    // invisible job), so the tool resolves the job before reading.
    await requireVisibleJobPosting(ctx, jobId);
    const people = await getJobPeople(ctx.db, employerViewer(ctx.viewer), jobId);
    return { jobId, people };
  },
});
