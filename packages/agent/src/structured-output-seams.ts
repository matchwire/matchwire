import type { Schema } from "ai";
import type { ZodType } from "zod";
import { JOB_CONDITION_COMPILE_RESULT_SCHEMA } from "./classify-job-condition";
import { COMPILE_RESULT_SCHEMA } from "./classify-private-condition";
import { criteriaExtractionSchema } from "./derive-job-criteria";
import { askedProfileFactsExtractionSchema } from "./detect-asked-profile-facts";
import { conversationReplyAnswerSchema } from "./draft-conversation-reply";
import { searchQueryExtractionSchema } from "./interpret-search-query";
import { fitJudgmentsExtractionSchema } from "./judge-job-fit";
import { occupationNormalizationSchema } from "./normalize-occupations";
import { briefRevisionExtractionSchema } from "./propose-brief-revision";
import { READ_AVAILABILITY_NOTE_SCHEMA } from "./read-availability-note";

/**
 * Every structured-output contract this package puts on the wire — the registry the live smoke lane
 * iterates (`run-structured-output-smoke.ts`), and the list by which the prompt evals call each lane in the
 * product's shape (`packages/evals/promptfoo/generate.mjs`): a name here is that lane's `vars.task`.
 *
 * It exists because a structured-output schema is only half ours. Anthropic compiles it into a grammar at
 * request time and can refuse the request outright ("the compiled grammar is too large"), and no injected
 * seam or unit test ever issues that request — the whole test lane replaces the provider call. So a schema
 * can be valid TypeScript, valid Zod, green in CI, and rejected 100% of the time in production. The only
 * check that sees it is a real request.
 *
 * The registry's walk covers `@matchwire/agent` only, and that IS the production strict-grammar surface:
 * `packages/jobs` holds no such call site (its own walk test pins the count at zero and sends any future
 * one here), and the import lanes parse fenced JSON via `generateText`, compiling no grammar at all.
 */
export interface StructuredOutputSeam {
  /** Stable name for the smoke lane's report. */
  name: string;
  /** The module defining the seam, as a repo-root-relative POSIX path. */
  file: string;
  /**
   * The EXACT value handed to `generateObject` — a Zod schema, or an AI SDK `Schema` where the seam
   * controls the JSON-Schema conversion (`zodSchema(..., { useReferences: true })`). Registering the
   * shipped object, not a rebuilt copy, is the point: the conversion is where the grammar risk lives.
   */
  schema: ZodType | Schema;
}

export const STRUCTURED_OUTPUT_SEAMS: readonly StructuredOutputSeam[] = [
  {
    name: "classify_private_condition",
    file: "packages/agent/src/classify-private-condition.ts",
    schema: COMPILE_RESULT_SCHEMA,
  },
  {
    name: "classify_job_condition",
    file: "packages/agent/src/classify-job-condition.ts",
    schema: JOB_CONDITION_COMPILE_RESULT_SCHEMA,
  },
  {
    name: "read_availability_note",
    file: "packages/agent/src/read-availability-note.ts",
    schema: READ_AVAILABILITY_NOTE_SCHEMA,
  },
  {
    name: "interpret_search_query",
    file: "packages/agent/src/interpret-search-query.ts",
    schema: searchQueryExtractionSchema,
  },
  {
    name: "judge_job_fit",
    file: "packages/agent/src/judge-job-fit.ts",
    schema: fitJudgmentsExtractionSchema,
  },
  {
    name: "propose_brief_revision",
    file: "packages/agent/src/propose-brief-revision.ts",
    schema: briefRevisionExtractionSchema,
  },
  {
    name: "derive_job_criteria",
    file: "packages/agent/src/derive-job-criteria.ts",
    schema: criteriaExtractionSchema,
  },
  {
    name: "detect_asked_profile_facts",
    file: "packages/agent/src/detect-asked-profile-facts.ts",
    schema: askedProfileFactsExtractionSchema,
  },
  {
    name: "draft_conversation_reply",
    file: "packages/agent/src/draft-conversation-reply.ts",
    schema: conversationReplyAnswerSchema,
  },
  {
    name: "normalize_occupations",
    file: "packages/agent/src/normalize-occupations.ts",
    schema: occupationNormalizationSchema,
  },
];
