import {
  CompanyProfileRefusedError,
  getCompanyProfileRecord,
  saveCompanyProfile,
} from "@matchwire/db";
import { COMPANY_PROFILE_VERSION, companyProfileSchema } from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import { defineTool, NO_SUBJECT, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Company-profile MCP tools expose the canonical company profile
 * (intro / facts / links, one row per organization) over the same `@matchwire/db`
 * choke points (`getCompanyProfileRecord` /
 * `saveCompanyProfile`, ADR-0101) as the web editing surface — nothing here
 * touches `organization_profiles` directly.
 *
 * - Both tools are organization-keyed with no input id: the caller's credential
 *   resolves the organization, so there is nothing to probe and no existence
 *   oracle to guard.
 * - `save_company_profile` is decided by the credential alone: the profile's
 *   candidate exposure is only ever the intro block on postings a human
 *   separately publishes per job, the web editing door has the same posture,
 *   and the choke point's strict Zod parse stays under every write.
 * - The tool synthesizes `schemaVersion` (`COMPANY_PROFILE_VERSION`), so
 *   callers describe the profile content only and version management stays
 *   server-side.
 * - The document's `version` rides the read and the save answer, and the save
 *   takes an optional `expectedVersion` — the `save_org_brief_defaults`
 *   contract: a caller that edits what it read passes that version, and a
 *   different current one refuses `profile_moved` with zero writes (product
 *   canon §5 — the same lock the `/company` editor holds). Omitted, the save
 *   is the whole-document replace it always was.
 */

const versionOutput = z
  .number()
  .int()
  .nonnegative()
  .describe("The profile's version; 0 when no profile has been created yet.");

export const getCompanyProfileTool = defineTool({
  kind: "read",
  name: "get_company_profile",
  scope: "company",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get the company profile",
  description:
    "Read the organization's canonical company profile: the intro (one Markdown block), the " +
    "facts (label and value), and the public links, with its version. This is the " +
    "material an agent speaks from about the company; candidates only ever see the intro, " +
    "on published postings. null means no profile has been created yet (version 0). Write " +
    "one with save_company_profile, passing this version as expectedVersion to edit what " +
    "you read. The company's legal name is not here; it lives on the organization itself.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {},
  outputSchema: {
    profile: companyProfileSchema
      .nullable()
      .describe("The organization's profile, or null when none has been created yet."),
    version: versionOutput,
  },
  async handler(_input, ctx) {
    const record = await getCompanyProfileRecord(ctx.db, employerViewer(ctx.viewer));
    return { profile: record?.profile ?? null, version: record?.version ?? 0 };
  },
});

export const saveCompanyProfileTool = defineTool({
  kind: "write",
  name: "save_company_profile",
  scope: "company",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Save the company profile",
  description:
    "Replace the organization's canonical company profile (whole-document semantics: omitted " +
    "sections are removed). Supply any of intro (one Markdown block), facts (ordered " +
    "label and value pairs), and links (ordered public URLs); the schema version is managed " +
    "server-side. Pass the version you read (get_company_profile) as expectedVersion to " +
    "edit what you read: a different current version refuses profile_moved with nothing " +
    "written, so re-read and re-apply your edit. Omitted, the save replaces whatever is " +
    "current. Candidates only ever see the intro, and only on published postings. Saving the " +
    "profile takes effect immediately within the " +
    "organization.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    intro: companyProfileSchema.shape.intro,
    facts: companyProfileSchema.shape.facts,
    links: companyProfileSchema.shape.links,
    expectedVersion: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "The version you read (get_company_profile; 0 when none existed); a different current version refuses profile_moved. Optional — omitted, the save replaces whatever is current.",
      ),
  },
  outputSchema: {
    profile: companyProfileSchema.describe("The saved profile, read back from the store."),
    version: versionOutput.describe("The profile's version after this save."),
  },
  async handler({ intro, facts, links, expectedVersion }, ctx) {
    const viewer = employerViewer(ctx.viewer);
    const profile = {
      schemaVersion: COMPANY_PROFILE_VERSION,
      ...(intro === undefined ? {} : { intro }),
      ...(facts === undefined ? {} : { facts }),
      ...(links === undefined ? {} : { links }),
    };
    let version: number;
    try {
      ({ version } = await saveCompanyProfile(ctx.db, viewer, {
        profile,
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      }));
    } catch (error) {
      if (error instanceof CompanyProfileRefusedError) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      throw error;
    }
    const saved = await getCompanyProfileRecord(ctx.db, viewer);
    if (saved === null) {
      // Unreachable after a committed save — surface as the non-leaky internal error.
      throw new Error("save_company_profile: profile missing after save");
    }
    return { profile: saved.profile, version };
  },
});
