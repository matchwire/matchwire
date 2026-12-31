import { createSoftRateLimit } from "./rate-limit-fail-open.server";
import { modelFor } from "@matchwire/agent";
import { getDb, getJobBrief, getJobPosting, type LlmSpendSeam, llmSpendSeam } from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import { briefGuidePrompt } from "@matchwire/prompts";
import {
  type BriefGuideResult,
  briefGuideResultSchema,
  type DisclosureContext,
  type SalaryRange,
} from "@matchwire/schema";
import { generateText } from "ai";

/**
 * The save-time brief guide seam (the `rewrite.server.ts` shape): one
 * synchronous `modelFor("fast")` call judging the SAVED brief + the posting's
 * published salary against five fixed points, parsed through the strict
 * `briefGuideResultSchema`. Nothing here persists — the guide is advisory,
 * runs after the save, and a failure leaves the saved brief untouched.
 */

/** Generous but bounded — five judgments take longer than one rewrite,
 * and the panel is a non-blocking fetcher, so headroom beats flaky 502s. */
const BRIEF_GUIDE_TIMEOUT_MS = 20_000;

/** The prompt's explicit empty-field wording (never an empty template slot). */
const EMPTY_FIELD = "(empty)";
const NO_PUBLIC_SALARY = "(not published)";

/** The rewrite lane's posture: 10/min per staff member, soft-skip without Redis. */
export const checkBriefGuideRateLimit = createSoftRateLimit({
  requests: 10,
  window: "1 m",
  prefix: "mw:rl:brief-guide",
});

/** The published salary as one plain prompt line (the model never sees raw JSON). */
function publicSalaryLine(salary: SalaryRange | undefined): string {
  if (salary === undefined) return NO_PUBLIC_SALARY;
  const min = salary.min === undefined ? "" : String(salary.min);
  const max = salary.max === undefined ? "" : String(salary.max);
  const range = min === "" && max === "" ? "(range unstated)" : `${min}-${max}`;
  return `${salary.currency} ${range} per ${salary.unit ?? "YEAR"}`;
}

/** Fenced or bare — take the outermost JSON object of the answer. */
function extractJsonObject(answer: string): string {
  const start = answer.indexOf("{");
  const end = answer.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("guide answer carries no JSON object");
  return answer.slice(start, end + 1);
}

export interface BriefGuideDeps {
  generate?: typeof generateText;
  /** The spend ledger's seam; defaults to the ledger over `getDb()`. */
  spend?: LlmSpendSeam;
}

/**
 * Judge the stored brief. Returns null for an invisible job (missing and
 * cross-organization are indistinguishable) — before any model call, so no
 * ledger row. Throws on LLM failure, timeout, or a malformed answer — the
 * route maps that to guide-unavailable while the saved brief stands. The one
 * model call lands one row on the spend ledger (ADR-0199), answer or failure.
 */
export async function runBriefGuide(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
  locale: string,
  deps: BriefGuideDeps = {},
): Promise<BriefGuideResult | null> {
  const record = await getJobPosting(
    getDb(),
    context,
    { side: "staff", personId: viewerPersonId },
    jobId,
  );
  if (record === null) return null;
  const brief = await getJobBrief(getDb(), context, jobId);
  const generate = deps.generate ?? generateText;
  const spend = deps.spend ?? llmSpendSeam(getDb());
  const { text } = await spend("brief_guide", () =>
    generate({
      model: modelFor("fast"),
      prompt: briefGuidePrompt({
        meetCriteria: brief?.meetCriteria ?? EMPTY_FIELD,
        declineCriteria: brief?.declineCriteria ?? EMPTY_FIELD,
        salaryLatitude: brief?.salaryLatitude ?? EMPTY_FIELD,
        talkingPoints: brief?.talkingPoints ?? EMPTY_FIELD,
        publicSalary: publicSalaryLine(record.posting.baseSalary),
        locale,
      }),
      abortSignal: AbortSignal.timeout(BRIEF_GUIDE_TIMEOUT_MS),
      experimental_telemetry: telemetrySettings("brief-guide"),
    }),
  );
  return briefGuideResultSchema.parse(JSON.parse(extractJsonObject(text)));
}
