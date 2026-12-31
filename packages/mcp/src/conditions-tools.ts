import { isoDatetimeSchema, writtenBy } from "@matchwire/schema";
import {
  countPublishedJobsInFrame,
  FrameConsultationNotFoundError,
  FRAME_PREFERENCE,
  listJobsInFrameForBrowse,
  type OccupationSemanticResult,
  ProfileSectionsInvalidError,
  ProfileVersionConflictError,
  saveCandidateProfileSections,
  searchOccupationsSemantic,
} from "@matchwire/db";
import { EMBEDDING_MODEL, embedTexts } from "@matchwire/rag";
import {
  conditionsFieldsInputSchema,
  employmentTypeSchema,
  employmentTypesCondition,
  frameFromProfile,
  JOB_FRAME_AXES,
  jobFactsSchema,
  jobFrameCountSchema,
  jobFrameSchema,
  jobSkillsFacetSchema,
  type OccupationSearchResultWire,
  type OccupationSemanticHitWire,
  occupationSearchModeSchema,
  occupationSemanticHitSchema,
  DEFAULT_LOCALE,
  supportedLocaleSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { isNewMatchingPaused } from "./matching-pause";
import {
  fillOccupations,
  OCCUPATION_ID_SENTENCE,
  occupationNamer,
  readerLocale,
} from "./occupation-display";
import {
  OCCUPATION_ROW_SENTENCE,
  refuseUnknownOccupations,
  resolveOrCreateOccupationInputs,
} from "./occupation-input";
import {
  DEFAULT_LIST_LIMIT,
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
} from "./pagination";
import { requireKnownPerson } from "./profile-tools";
import { readCandidateProfileForCredential } from "./profile-read";
import { CONNECTED_PERSON_ID, defineTool, NO_SUBJECT, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Desired-condition MCP tools mirror `/conditions` over the same
 * seams as the web panel; nothing here re-implements a merge, search, or count:
 *
 * - `save_conditions` is the section-merge write twin of the web
 *   `save-conditions` action: both call the single `saveCandidateProfileSections`
 *   choke point (`@matchwire/db`: read→merge→re-parse→save in one
 *   transaction), so the two writers cannot drift. No whole-document
 *   replace: only the present sections move.
 * - `search_occupations` is the agent door onto the meaning-based occupation
 *   choke (`searchOccupationsSemantic` — GLOBAL REFERENCE,
 *   organization-independent; the typed phrase is embedded once through the
 *   rag seam, exact display-name matches come first, every hit is named in
 *   the requested language) — the same door the web `/api/occupations` route
 *   reads, answering the same `{ mode, hits }` wire shape; a hit is stored by
 *   its number alone (ADR-0237 — the save choke drops a name riding along). A
 *   word the vocabulary does not know is passed as `{ name }` alone and
 *   becomes a row before the save
 *   (`resolveOrCreateOccupationInputs`) — the same choke the web route's
 *   "add as typed" action calls.
 * - `count_jobs_in_frame` reads the frame-count aggregation
 *   (`countPublishedJobsInFrame`) over the frame derived from the SAVED
 *   profile (`frameFromProfile`) — the report's server-side derivation, not
 *   the edit surface's client-side one. The frame rides the output so the
 *   agent can SEE which occupation ids it counts on.
 * - `list_jobs_in_frame` is the count's listing twin: the same
 *   derived frame fed to the shared browse composition
 *   `listJobsInFrameForBrowse` (`@matchwire/db`) — the "list → log" core the
 *   web `/search` default view reads through — so the agent walks exactly the
 *   set and order the person's own search page shows, with every returned row
 *   logged as an impression (exposure-or-fail, ADR-0072). Its per-call
 *   `skills` narrowing is the search band's skills chips (ADR-0242): the same
 *   `jobWithinSkills` predicate the web `/search` passes, never saved and
 *   never a frame arm — the answer echoes the applied spellings as
 *   `narrowedBy.skills` BESIDE the frame. The count tool takes no skills: it
 *   counts the saved frame alone (D-120 (4)).
 *
 * The two market reads are candidate-realm with a required persona binding
 * (ADR-0171): the person's own agent reads the person's saved conditions, and
 * the person reads the whole market (ADR-0070 — the candidate face has no
 * organization axis). An employer never reads a candidate's saved conditions
 * by naming the person; it sees how a candidate fits its own postings on the
 * rows of the lists of people who surfaced in its organization.
 */

/** Stable refusal for a person the caller cannot see — the profile-tools text. */
const NO_SUCH_PERSON_MESSAGE = "no such person in this organization";

/** The shared conditions vocabulary line (five axes). */
const CONDITIONS_VOCABULARY =
  "Save occupation ids, location codes, annual pay floors by currency, office frequency " +
  "and at least one employment type. Choose all types for no restriction. Employment types " +
  "do not narrow matching while not_looking.";

export const saveConditionsTool = defineTool({
  kind: "write",
  name: "save_conditions",
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Save desired conditions",
  description:
    "Update the person's preferences without replacing omitted fields. Read " +
    "get_candidate_profile first and pass version as expectedVersion. Prefer this over " +
    "update_candidate_profile for preferences. A null desiredOfficeFrequency or " +
    "currentSalary clears it. Removing locations also deletes salary limits whose currency " +
    "came only from them. " +
    CONDITIONS_VOCABULARY +
    " Supply { name } alone to create an unknown occupation. Only the id is stored. Others " +
    "see it in suggestions after nightly processing. Check the result with " +
    "count_jobs_in_frame. " +
    OCCUPATION_ROW_SENTENCE +
    " To edit a frame card's preference and set it aside, pass its ref from get_patrol_digest " +
    "as frameAxis. Otherwise omit it.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    expectedVersion: z
      .number()
      .int()
      .positive()
      .describe(
        "Version from get_candidate_profile.version. On a conflict, read the profile again and reapply only the intended changes.",
      ),
    ...conditionsFieldsInputSchema.shape,
    frameAxis: z
      .enum(JOB_FRAME_AXES)
      .optional()
      .describe(
        "Edit desiredOccupations for occupation, desiredLocations for location, desiredSalaries for salary or desiredOfficeFrequency for workstyle.",
      ),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    version: z.number().int().positive().describe("The newly appended profile version."),
  },
  refineInput(input) {
    if (input.frameAxis !== undefined) {
      const field = FRAME_PREFERENCE[input.frameAxis];
      if (input[field] === undefined) {
        throw new z.ZodError([
          {
            code: "custom",
            path: [field],
            message: `Include ${field} to answer this frame card`,
            input: input[field],
          },
        ]);
      }
    }
    return input;
  },
  async handler({ personId, expectedVersion, desiredOccupations, frameAxis, ...rest }, ctx) {
    await requireKnownPerson(ctx, personId);
    // For a frame answer, creating the occupation must roll back with the dismissal.
    const fields =
      desiredOccupations === undefined || frameAxis !== undefined
        ? rest
        : {
            ...rest,
            desiredOccupations: await resolveOrCreateOccupationInputs(ctx, desiredOccupations),
          };
    // One choke call: `saveCandidateProfileSections` owns the
    // read→version-check→merge→re-parse→save loop — the keys of
    // `conditionsFieldsSchema` are a subset of the section vocabulary. Only
    // error translation stays here: this surface maps failures to
    // `invalid_conditions`.
    // A nonexistent person already refused `not_found` in the pre-check
    // above.
    let saved: Awaited<ReturnType<typeof saveCandidateProfileSections>>;
    try {
      saved = await saveCandidateProfileSections(
        ctx.db,
        {
          personId,
          sections: fields,
          ...(frameAxis !== undefined && {
            frameAnswer: {
              axis: frameAxis,
              ...(desiredOccupations !== undefined && { desiredOccupations }),
            },
          }),
          expectedVersion,
        },
        { source: "mcp", operation: ctx.activity?.operation ?? null },
      );
    } catch (error) {
      if (error instanceof ProfileSectionsInvalidError) {
        throw new ToolRefusedError(
          error.message,
          { code: "refused", reason: "invalid_conditions" },
          { key: "invalid_conditions", values: { issues: error.issuesText } },
        );
      }
      if (
        error instanceof ProfileVersionConflictError ||
        error instanceof FrameConsultationNotFoundError
      ) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      refuseUnknownOccupations(error);
    }
    return { personId, version: saved.version };
  },
});

export const searchOccupationsTool = defineTool({
  kind: "read",
  name: "search_occupations",
  scope: "search",
  realm: "both",
  subject: NO_SUBJECT,
  title: "Search the occupation vocabulary",
  description:
    "Find occupation ids for a job title in any language. Start with this before saving an " +
    "occupation. Exact names come first, then semantic matches. In exact_only mode there was " +
    "no embedding. Save { id } for a hit. The name is for display in the requested language " +
    "and is never stored with an id. For no hit, pass { name } to create the occupation " +
    "instead of guessing. On a person's connection, use save_conditions. On a company's " +
    "connection, use create_job_posting or update_job_posting.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    query: z
      .string()
      .max(200)
      .describe("The phrase to resolve, in any language. Empty returns no hits."),
    locale: supportedLocaleSchema
      .optional()
      .describe("Language of the returned names; default: the connection's language."),
    limit: z.number().int().min(1).max(20).optional().describe("Result cap, 1..20 (default 10)."),
  },
  outputSchema: {
    mode: occupationSearchModeSchema,
    hits: z
      .array(occupationSemanticHitSchema)
      .describe(
        "Ranked hits, best first: exact display-name matches, then the nearest by meaning.",
      ),
  },
  async handler({ query, locale, limit }, ctx) {
    // The compile pin: the db seam's result in, the canonical wire type out.
    // The per-hit return type is spelled so excess-property checking runs on
    // the projection — the distance stays inside the server (it orders; it
    // means nothing here); the SDK's strict output schema is this pin's
    // runtime twin.
    const result: OccupationSemanticResult = await searchOccupationsSemantic(ctx.db, {
      query,
      // The connection's language (Accept-Language over HTTP, MW_MCP_LOCALE over
      // stdio) is the one default — the same SupportedLocale the web passes through.
      locale: locale ?? ctx.locale ?? DEFAULT_LOCALE,
      ...(limit === undefined ? {} : { limit }),
      embed: embedTexts,
      model: EMBEDDING_MODEL,
    });
    const wire: OccupationSearchResultWire = {
      mode: result.mode,
      hits: result.hits.map(
        ({ id, name, exact }): OccupationSemanticHitWire => ({ id, name, exact }),
      ),
    };
    return wire;
  },
});

export const countJobsInFrameTool = defineTool({
  kind: "read",
  name: "count_jobs_in_frame",
  scope: "search",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Count published jobs in the person's frame",
  description:
    "Count published jobs within the person's saved preferences, including new arrivals in " +
    "seven days and salary counts by currency. Start with this and get_candidate_profile. " +
    "The search combines occupation ids, location, salary, office frequency and employment " +
    "type across companies accepting new relationships. Empty occupation and employment type " +
    "filters impose no restriction. A subset of types excludes unspecified ones. Recount " +
    "after save_conditions and use list_jobs_in_frame for the jobs.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    frame: jobFrameSchema,
    count: jobFrameCountSchema,
  },
  async handler({ personId }, ctx) {
    const record = await readCandidateProfileForCredential(ctx, personId);
    if (record === null) {
      throw new ToolRefusedError(
        NO_SUCH_PERSON_MESSAGE,
        { code: "not_found" },
        {
          key: "not_found",
          values: { resource: "person" },
        },
      );
    }
    const frame = frameFromProfile(record.resume);
    // The credential IS the person, so it counts the whole market (ADR-0070:
    // one shared marketplace, no organization axis on the candidate face).
    // The candidate face (ADR-0133): an organization not taking new
    // relationships has its postings counted out, through the same seam the
    // web /search rail passes — the read asks once per organization.
    const count = await countPublishedJobsInFrame(ctx.db, frame, {
      isOrganizationExcluded: isNewMatchingPaused,
    });
    return { personId, frame, count };
  },
});

export const listJobsInFrameTool = defineTool({
  kind: "read",
  name: "list_jobs_in_frame",
  scope: "search",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "List published jobs in the person's frame",
  description:
    "List published jobs that meet the person's saved preferences, newest first. Use " +
    "count_jobs_in_frame for the count before temporary filters. Only companies taking new " +
    "relationships appear. Override employmentTypes or require every skill by normalized " +
    "exact match for this call only. Use save_conditions to change saved preferences. Each " +
    "result records an impression. Pass jobId to get_published_job_posting for details. " +
    LAST_PAGE_SENTENCE +
    " " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    employmentTypes: z
      .array(employmentTypeSchema)
      .optional()
      .describe(
        "Employment types for this search. Omit or send an empty list to keep the saved types. Select all types to include jobs with no disclosed type. See frame.employmentTypes for the types applied.",
      ),
    skills: z
      .array(jobSkillsFacetSchema.element)
      .optional()
      .describe(
        "Narrow THIS call to postings that list EVERY named skill — the search page's band's " +
          "skills chips: normalized-exact (width, case, whitespace and katakana/hiragana folded; " +
          'never a substring, so "Go" does not match "Google"), in the posting\'s skills or ' +
          "skillRequirements, required and preferred alike; postings listing no skills fall out. " +
          "Absent or empty = no narrowing. Never saved and not a frame arm — the answer's " +
          "narrowedBy.skills shows what was applied, separately from frame. Pass the same skills " +
          "on every page of one walk.",
      ),
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    frame: jobFrameSchema,
    total: z
      .int()
      .min(0)
      .describe(
        "Number of published postings matching the applied conditions and any skills filter, without jobs on hold, filled or closed. Use nextCursor to request another page.",
      ),
    narrowedBy: z
      .strictObject({
        skills: z
          .array(writtenBy("candidate", jobSkillsFacetSchema.element))
          .min(1)
          .describe(
            "The skill spellings this call was narrowed by, as passed (trimmed, in order).",
          ),
      })
      .optional()
      .describe(
        "Present only when skills narrowed this call: the applied skill spellings as passed. The " +
          "frame has no skills arm, so the narrowing is reported here, beside it.",
      ),
    rows: z
      .array(
        z.strictObject({
          jobId: z.uuid().describe("Job ID to read with get_published_job_posting."),
          orgName: writtenBy("company", z.string()).describe(
            "The hiring organization's display name.",
          ),
          publishedAt: isoDatetimeSchema().describe(
            "When the posting was published (the sort key — newest first).",
          ),
          facts: jobFactsSchema,
        }),
      )
      .describe("One page, published desc — the fixed most-recently-published-first order."),
    nextCursor: nextCursorOutput,
  },
  async handler({ personId, employmentTypes, skills, limit, cursor }, ctx) {
    const record = await readCandidateProfileForCredential(ctx, personId);
    if (record === null) {
      throw new ToolRefusedError(
        NO_SUCH_PERSON_MESSAGE,
        { code: "not_found" },
        {
          key: "not_found",
          values: { resource: "person" },
        },
      );
    }
    // The shared browse composition is the same "list → log" core
    // the web /search default view delegates to — page semantics, ranker
    // stamp, and exposure-or-fail logging live there, nothing re-implemented
    // here. An invalid cursor's InvalidCursorError maps centrally in
    // registerProductTool before the read model opens any
    // transaction, so nothing is logged.
    // The count tool's rule, verbatim: the person reads the whole market.
    // The employment override replaces the frame's own arm for this call (the
    // web band's `emp`), through the same condition spelling the saved value
    // takes — so the answer's frame shows exactly what was counted.
    const saved = frameFromProfile(record.resume);
    const frame =
      employmentTypes === undefined || employmentTypes.length === 0
        ? saved
        : { ...saved, employmentTypes: employmentTypesCondition(employmentTypes) ?? [] };
    // The skills narrowing rides BESIDE the frame (ADR-0242): the same optional
    // `skills` input the web `/search` band passes to the shared browse
    // composition, so the page and its total narrow together on one WHERE.
    // Absent and [] read alike (the employment override's posture); the
    // spellings go to the predicate as passed — it normalizes — and come back
    // verbatim as `narrowedBy.skills`, never folded into the frame, which has
    // no such arm.
    const narrowedBy = skills !== undefined && skills.length > 0 ? { skills } : undefined;
    const page = await listJobsInFrameForBrowse(ctx.db, {
      frame,
      ...(narrowedBy !== undefined && { skills: narrowedBy.skills }),
      // The count tool's exclusion, verbatim (ADR-0133): the candidate face
      // leaves out the postings of an organization not taking new
      // relationships.
      isOrganizationExcluded: isNewMatchingPaused,
      ...(cursor !== undefined && { cursor }),
      limit: limit ?? DEFAULT_LIST_LIMIT,
      surface: "mcp:job-frame-browse",
      viewerToken: ctx.viewer.viewerToken,
    });
    // The rows' facts carry the occupation names in the person's own
    // language, read once for the page; the frame keeps its numbers (counted
    // by id).
    const name = await occupationNamer(
      ctx,
      await readerLocale(ctx, { personId }),
      page.rows.map((row) => row.facts.occupations),
    );
    return {
      personId,
      frame,
      ...(narrowedBy !== undefined && { narrowedBy }),
      total: page.total,
      rows: page.rows.map((row) => ({
        ...row,
        publishedAt: row.publishedAt.toISOString(),
        facts: fillOccupations(row.facts, name),
      })),
      nextCursor: page.nextCursor,
    };
  },
});
