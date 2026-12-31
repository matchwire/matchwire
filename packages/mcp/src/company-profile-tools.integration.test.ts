import { organizationProfiles } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { COMPANY_PROFILE_VERSION, type ViewerContext } from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getCompanyProfileTool, saveCompanyProfileTool } from "./company-profile-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeOf, toolErrorEnvelopeSchema } from "./tool-error";

/**
 * With a real database, the two company-profile tools preserve their choke
 * points. Strict-schema violations surface as input errors with zero writes;
 * `save_company_profile` synthesizes `schemaVersion`, so callers never send one. The
 * optimistic lock rides the contract additively: the read carries `version`
 * (0 before the first save), the save takes an optional `expectedVersion`
 * and answers the new `version`, and a stale `expectedVersion` is the typed
 * `profile_moved` refusal with zero writes — the omitted form stays the
 * whole-document replace.
 */

const INPUT = {
  intro: "## About us\nWe build an AI-native talent marketplace.",
  facts: [
    { label: "Founded", value: "2025" },
    { label: "Headcount", value: "12 people" },
  ],
  links: [{ label: "Company website", url: "https://example.com" }],
};

let t: TestDb;
let organizationId: string;
let viewer: ViewerContext;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  const org = (
    await t.db.execute(
      `INSERT INTO organizations (name) VALUES ('profile organization') RETURNING id`,
    )
  ).rows[0] as { id: string };
  organizationId = org.id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
});

async function connectedClient(forOrg = () => viewer) {
  const ctx: ToolContext = {
    db: t.db,
    viewer: forOrg(),
    credential: { scopes: ["company:read", "company:write"], personId: null, realm: "employer" },
  };
  return await connectTools([getCompanyProfileTool, saveCompanyProfileTool], ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

describe("get_company_profile", () => {
  it("returns profile: null for a organization that has not created one", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "get_company_profile", {});
      expect(result.isError).toBeUndefined();
      expect(z.object(getCompanyProfileTool.outputSchema).parse(result.structuredContent)).toEqual({
        profile: null,
        version: 0,
      });
    } finally {
      await close();
    }
  });
});

describe("save_company_profile is explicitly ungated", () => {
  it("stores the profile on the first call — schemaVersion synthesized, read-back canonical", async () => {
    const { client, close } = await connectedClient();
    try {
      const saved = await call(client, "save_company_profile", INPUT);
      expect(saved.isError).toBeUndefined();
      const output = z.object(saveCompanyProfileTool.outputSchema).parse(saved.structuredContent);
      expect(output.profile).toEqual({ schemaVersion: COMPANY_PROFILE_VERSION, ...INPUT });

      const read = await call(client, "get_company_profile", {});
      const profile = z
        .object(getCompanyProfileTool.outputSchema)
        .parse(read.structuredContent).profile;
      expect(profile).toEqual(output.profile);
      // A fact is label + value only: no `source` key comes back (D-156).
      for (const fact of profile?.facts ?? [])
        expect(Object.keys(fact)).toEqual(["label", "value"]);
    } finally {
      await close();
    }
  });

  it("a fact carrying `source` is refused by the input schema with ZERO writes (D-156)", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "save_company_profile", {
        facts: [{ label: "Founded", value: "2025", source: "Company website" }],
      });
      expect(refused.isError).toBe(true);
      expect(refused.content[0]?.text).toMatch(/source/);
      expect(await t.db.select().from(organizationProfiles)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a strict-schema violation is an input error with ZERO writes", async () => {
    const { client, close } = await connectedClient();
    try {
      // facts must be non-empty when present (the nonempty-optional posture).
      const refused = await call(client, "save_company_profile", { facts: [] });
      expect(refused.isError).toBe(true);
      expect(await t.db.select().from(organizationProfiles)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("the optimistic lock on save_company_profile", () => {
  it("version rides the read (0 → 1), expectedVersion 0 saves to version 1, the same stale 0 refuses profile_moved with the document untouched, and omitted still replaces", async () => {
    const { client, close } = await connectedClient();
    try {
      const saved = await call(client, "save_company_profile", { ...INPUT, expectedVersion: 0 });
      expect(saved.isError).toBeUndefined();
      const output = z.object(saveCompanyProfileTool.outputSchema).parse(saved.structuredContent);
      expect(output.version).toBe(1);
      expect(output.profile).toEqual({ schemaVersion: COMPANY_PROFILE_VERSION, ...INPUT });

      const read = await call(client, "get_company_profile", {});
      expect(z.object(getCompanyProfileTool.outputSchema).parse(read.structuredContent)).toEqual({
        profile: output.profile,
        version: 1,
      });

      // The stale read: typed refusal, zero writes.
      const refused = await call(client, "save_company_profile", {
        intro: "Stale tab overwrite",
        expectedVersion: 0,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "refused",
        reason: "profile_moved",
        details: { expectedVersion: 0, latestVersion: 1 },
      });
      expect(refused.content[0]?.text).not.toMatch(/MW-\d+/);
      const afterRefusal = await call(client, "get_company_profile", {});
      expect(
        z.object(getCompanyProfileTool.outputSchema).parse(afterRefusal.structuredContent),
      ).toEqual({ profile: output.profile, version: 1 });

      // The version actually read passes and mints 2; omitted replaces (3).
      const next = await call(client, "save_company_profile", {
        intro: INPUT.intro,
        expectedVersion: 1,
      });
      expect(next.isError).toBeUndefined();
      expect(
        z.object(saveCompanyProfileTool.outputSchema).parse(next.structuredContent).version,
      ).toBe(2);
      const ungated = await call(client, "save_company_profile", { intro: "Save without version" });
      expect(ungated.isError).toBeUndefined();
      expect(
        z.object(saveCompanyProfileTool.outputSchema).parse(ungated.structuredContent),
      ).toEqual({
        profile: { schemaVersion: COMPANY_PROFILE_VERSION, intro: "Save without version" },
        version: 3,
      });
    } finally {
      await close();
    }
  });

  it("a negative or fractional expectedVersion is an input error with ZERO writes", async () => {
    const { client, close } = await connectedClient();
    try {
      for (const expectedVersion of [-1, 0.5]) {
        const refused = await call(client, "save_company_profile", { ...INPUT, expectedVersion });
        expect(refused.isError, String(expectedVersion)).toBe(true);
      }
      expect(await t.db.select().from(organizationProfiles)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});
