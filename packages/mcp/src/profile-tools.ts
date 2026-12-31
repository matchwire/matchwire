import { candidateLabels } from "./screen-labels";
import { isoDatetimeSchema, writtenBy } from "@matchwire/schema";
import {
  getPersonOnboardedAt,
  getPersonToken,
  ProfileSectionsInvalidError,
  ProfileVersionConflictError,
  saveCandidateProfile,
  saveCandidateProfileSections,
  withDesiredOccupationNames,
} from "@matchwire/db";
import {
  anonymousCandidateProfileSchema,
  CANDIDATE_AGENT_JOB_LENSES,
  CANDIDATE_MATCHING_NEEDS,
  type CandidateProfile,
  candidateProfileMatchReadiness,
  candidateProfileSchema,
  candidateProfileSectionsInputSchema,
  deriveCandidateAgentRunState,
  deriveUnmetMatchingNeeds,
  fromJsonResume,
  profileCompleteness,
  profileCompletenessSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { OCCUPATION_ID_SENTENCE, readerLocale } from "./occupation-display";
import {
  OCCUPATION_ROW_SENTENCE,
  refuseUnknownOccupations,
  resolveOrCreateOccupationInputs,
} from "./occupation-input";
import { readCandidateProfileForCredential } from "./profile-read";
import { CONNECTED_PERSON_ID, defineTool, type ToolContext, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Candidate-profile MCP tools mirror the web editor over the same
 * `@matchwire/db` choke points — the read through the one
 * `readCandidateProfileForCredential` seam,
 * `saveCandidateProfileSections` for section merges, and
 * `saveCandidateProfile` for the documented-lossy `import_resume` replacement.
 * Nothing here reads or writes `persons.resume` or
 * `profile_versions` directly.
 *
 * - Every tool here is candidate-realm with a required persona binding
 *   (ADR-0171): the person's own agent reads and writes the person's own
 *   whole document. An employer reads a candidate's document only on the
 *   rows of the lists of people who surfaced in its organization (ADR-0200).
 * - Writes are decided by the credential alone — scope and persona binding
 *   (ADR-0105); a nonexistent person refuses `not_found` before any write.
 * - Every committed save carries its `rag:reindex_person` enqueue inside
 *   the choke point's own
 *   transaction (ADR-0082): the save and its job commit or
 *   roll back together, so nothing here enqueues or reports enqueue state.
 */

/** Stable refusal for a person the caller cannot see — same text for nonexistent and cross-organization. */
const NO_SUCH_PERSON_MESSAGE = "no such person in this organization";

/** How to tag a claim the agent writes; `field` is where the tool's own input carries the tag. */
const provenanceInstruction = (field: string): string =>
  `Tag claims you author in ${field}: \`observed\` for facts you saw evidence ` +
  "for, `inferred` for conclusions you derived, `provided` only for what the candidate stated.";

/**
 * The candidate self-setting writes' shared pre-check: an invisible person
 * refuses with the same stable message as the read path, before any write.
 * Shared by every person-axis candidate write (profile, intent, conditions,
 * availability, notification preferences, person webhooks) so the refusal is
 * ONE shape across the surface.
 */
export async function requireKnownPerson(ctx: ToolContext, personId: string): Promise<void> {
  if ((await getPersonToken(ctx.db, personId)) === null) {
    throw new ToolRefusedError(
      NO_SUCH_PERSON_MESSAGE,
      { code: "not_found" },
      {
        key: "not_found",
        values: { resource: "person" },
      },
    );
  }
}

function refuseInvalidProfile(error: unknown) {
  if (error instanceof z.ZodError) {
    const issues = error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new ToolRefusedError(
      `the imported profile is invalid — ${issues}`,
      { code: "refused", reason: "invalid_profile" },
      { key: "invalid_conditions", values: { issues } },
    );
  }
}

/**
 * `import_resume`'s whole-document write path: save through the choke point
 * (typed rejects become stable, verbatim-safe refusals so an agent can react
 * to a version conflict). The reindex and the save's other enqueues ride the
 * choke point's transaction, so there is nothing to pair here.
 * `update_candidate_profile` instead writes through
 * `saveCandidateProfileSections`, preserving section-merge semantics.
 */
async function saveProfile(
  ctx: ToolContext,
  input: { personId: string; resume: CandidateProfile; expectedVersion: number },
): Promise<{ version: number; resume: CandidateProfile }> {
  try {
    return await saveCandidateProfile(ctx.db, input, {
      source: "mcp",
      operation: ctx.activity?.operation ?? null,
    });
  } catch (error) {
    // The conflict names expected + latest versions so the agent can re-read.
    if (error instanceof ProfileVersionConflictError) {
      throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
    }
    // Write constraints are stricter than the read schema. Return safe validation details
    // so the caller can correct their own document.
    refuseInvalidProfile(error);
    refuseUnknownOccupations(error);
  }
}

export const getCandidateProfileTool = defineTool({
  kind: "read",
  name: "get_candidate_profile",
  screenLabels: candidateLabels,
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Get a candidate profile",
  description:
    "Read the person's full CandidateProfile and version. Start with this before any profile " +
    "change. Use version as expectedVersion. " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    level: z
      .enum(["full", "anonymous"])
      .describe("Always full: the person reads their own whole document."),
    handle: writtenBy("candidate", z.string().min(1).max(16))
      .optional()
      .describe(
        "Stable pseudonymous call-name — present only at level anonymous, which this read never answers.",
      ),
    profile: z
      .union([candidateProfileSchema, anonymousCandidateProfileSchema])
      .describe("The person's own whole profile."),
    version: z
      .number()
      .int()
      .nonnegative()
      .describe("Latest profile version — pass as expectedVersion on update/import."),
    updatedAt: isoDatetimeSchema().describe(
      "When the profile owner was last updated (ISO 8601, UTC).",
    ),
    completeness: profileCompletenessSchema
      .optional()
      .describe("Profile completeness meter — present only at level full."),
    matching: z
      .object({
        running: z
          .boolean()
          .describe("Whether matching runs for this person now: true exactly when lacks is empty."),
        lacks: z
          .array(z.enum(CANDIDATE_MATCHING_NEEDS))
          .describe(
            "Every need of matching that is not met; a need that is not listed is met. " +
              "intent: neither mobility is open_to_move or actively_looking nor sideJobDesire is " +
              "open (save_intent). entry: no work-history or education entry " +
              "(update_candidate_profile). desired_location: no desired location " +
              "(save_conditions). setup: the person has not finished setup on the screen; no " +
              "tool does it, and a write is saved before it.",
          ),
        lens: z
          .enum(CANDIDATE_AGENT_JOB_LENSES)
          .optional()
          .describe(
            "Present only while matching runs: which jobs it covers. full: every published job that is recruiting, " +
              "because mobility is open_to_move or actively_looking. side_job_only: side jobs " +
              "only, because mobility is not_looking and sideJobDesire is open.",
          ),
      })
      .describe(
        "What matching still needs of this person, as registered facts. Say only what lacks lists.",
      ),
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
    // The names ride in the person's own saved language: the number is the
    // identity.
    const locale = await readerLocale(ctx, { personId });
    // The run-state rule's own input, built as the scan builds it, so the read and the scan agree.
    const needs = {
      mobility: record.intentFields.mobility,
      sideJobDesire: record.intentFields.sideJobDesire,
      onboardedAt: await getPersonOnboardedAt(ctx.db, personId),
      hasProfileMaterial: candidateProfileMatchReadiness(record.resume).ready,
      hasDesiredLocations: (record.resume.desiredLocations?.length ?? 0) > 0,
    };
    const lacks = deriveUnmetMatchingNeeds(needs);
    const state = deriveCandidateAgentRunState(needs);
    return {
      personId: record.personId,
      level: "full" as const,
      profile: await withDesiredOccupationNames(ctx.db, { locale, doc: record.resume }),
      version: record.version,
      updatedAt: record.updatedAt.toISOString(),
      completeness: profileCompleteness(record.resume),
      matching: { running: state.running, lacks, ...(state.running ? { lens: state.lens } : {}) },
    };
  },
});

export const updateCandidateProfileTool = defineTool({
  kind: "write",
  name: "update_candidate_profile",
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Update a candidate profile",
  description:
    "Update selected profile sections. Read get_candidate_profile first and pass version as " +
    "expectedVersion. Send changed sections only. Arrays replace all entries. Clear with [] " +
    "except desiredEmploymentTypes and desiredLocations. Null clears a scalar except " +
    "sideJobDesire. Removing locations drops salary limits in currencies derived only from " +
    "them. For desiredOccupations supply { id } or create with { name } alone. Only ids are " +
    "stored. " +
    provenanceInstruction("the entry's provenance") +
    " " +
    OCCUPATION_ROW_SENTENCE,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    profile: candidateProfileSectionsInputSchema,
    expectedVersion: z
      .number()
      .int()
      .positive()
      .describe(
        "Version from get_candidate_profile.version. On a conflict, read the profile again and reapply only the intended changes.",
      ),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    version: z.number().int().positive().describe("The newly appended profile version."),
  },
  async handler(input, ctx) {
    await requireKnownPerson(ctx, input.personId);
    // A `{ name }`-only occupation becomes a row here, before the save choke
    // (which stores the numbers alone).
    const { desiredOccupations, ...rest } = input.profile;
    const sections =
      desiredOccupations === undefined
        ? rest
        : {
            ...rest,
            desiredOccupations: await resolveOrCreateOccupationInputs(ctx, desiredOccupations),
          };
    try {
      const { version } = await saveCandidateProfileSections(
        ctx.db,
        {
          personId: input.personId,
          sections,
          expectedVersion: input.expectedVersion,
        },
        { source: "mcp", operation: ctx.activity?.operation ?? null },
      );
      return { personId: input.personId, version };
    } catch (error) {
      if (error instanceof ProfileSectionsInvalidError) {
        // A merged document that violates a cross-field invariant is a caller
        // bug, refused with the caller's own issues and zero writes.
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error), {
          key: "invalid_conditions",
          values: { issues: error.issuesText },
        });
      }
      if (error instanceof ProfileVersionConflictError) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      refuseUnknownOccupations(error);
    }
  },
});

export const importResumeTool = defineTool({
  kind: "write",
  name: "import_resume",
  scope: "profile",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Import a JSON Resume",
  description:
    "Replace the entire profile with JSON Resume, losing missing and unmappable fields. " +
    "Plain JSON Resume also clears mobility and preferences. Removing a saved name is " +
    "refused. Preserve x_matchwire extensions. " +
    provenanceInstruction(
      "each entry's x_matchwire.provenance (languages: x_matchwire.languages)",
    ) +
    " " +
    OCCUPATION_ID_SENTENCE +
    " " +
    OCCUPATION_ROW_SENTENCE,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    resume: z
      .record(z.string(), z.unknown())
      .describe("A JSON Resume document object (x_matchwire extensions honored)."),
    expectedVersion: z
      .number()
      .int()
      .positive()
      .describe("The version you loaded — optimistic concurrency, same as update."),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    profile: candidateProfileSchema.describe("The profile saved from the imported resume."),
    version: z.number().int().positive().describe("The newly appended profile version."),
  },
  refineInput(input) {
    // A document that cannot project to a valid profile is a caller bug. The
    // projector's ZodError surfaces its safe issues here, before any write.
    fromJsonResume(input.resume);
    return input;
  },
  async handler(input, ctx) {
    await requireKnownPerson(ctx, input.personId);
    const profile = fromJsonResume(input.resume);
    // Import replaces the whole document. A nameless import is valid until the person
    // stores a name. Refuse to erase a stored name and check the version on save so a
    // concurrent edit cannot lose it either.
    if (profile.basics.name === undefined) {
      const stored = await readCandidateProfileForCredential(ctx, input.personId);
      const storedName = stored?.resume.basics.name;
      if ((storedName ?? "").trim() !== "") {
        const issues =
          "basics.name: import cannot drop the stored name — the person already has one; add basics.name and retry";
        throw new ToolRefusedError(
          `the imported profile is invalid — ${issues}`,
          { code: "refused", reason: "invalid_profile" },
          { key: "invalid_conditions", values: { issues } },
        );
      }
    }
    const { version, resume } = await saveProfile(ctx, {
      personId: input.personId,
      resume: profile,
      expectedVersion: input.expectedVersion,
    });
    const locale = await readerLocale(ctx, { personId: input.personId });
    return {
      personId: input.personId,
      profile: await withDesiredOccupationNames(ctx.db, { locale, doc: resume }),
      version,
    };
  },
});
