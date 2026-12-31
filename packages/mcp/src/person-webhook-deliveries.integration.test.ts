import {
  createPersonWebhookChannel,
  organizations,
  persons,
  publishNotification,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  NOTIFICATION_EVENT_VERSION,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createPersonWebhookEndpointTool,
  deletePersonWebhookEndpointTool,
  listPersonWebhookDeliveriesTool,
  listPersonWebhookEndpointsTool,
  rotatePersonWebhookEndpointSecretTool,
  updatePersonWebhookEndpointTool,
} from "./person-webhook-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, `list_person_webhook_deliveries` pages the caller's
 * attempt log by keyset cursor and refuses a bad cursor with the standard
 * envelope. The pin to the caller's own person (a foreign endpointId filter is
 * an empty page, never an oracle) and the endpointId/status filters are the
 * choke point's, held in `packages/db/src/person-webhook-delivery.integration.test.ts`.
 * The show-once lifecycle and guard refusals live in
 * `person-webhook-tools.integration.test.ts`.
 */

const ALL_TOOLS = [
  createPersonWebhookEndpointTool,
  listPersonWebhookEndpointsTool,
  updatePersonWebhookEndpointTool,
  rotatePersonWebhookEndpointSecretTool,
  deletePersonWebhookEndpointTool,
  listPersonWebhookDeliveriesTool,
];

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let personId: string;
let subjectToken: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "person webhook organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: "Taro Candidate", resume: resume as never })
      .returning(),
  );
  personId = person.id;
  subjectToken = person.subjectToken;
});

function context(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId, realm: "candidate" },
  };
}

async function connectedClient(ctx: ToolContext = context()) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

describe("list_person_webhook_deliveries", () => {
  /** Fan one candidate-receivable event out to the person's endpoints (the choke path). */
  async function fanOut(recipientToken: string, occurredAt: Date): Promise<void> {
    const result = await publishNotification(
      t.db,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        addressedTo: "candidate",
        kind: "interview_schedule_updated",
        organizationId,
        recipientToken,
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
        occurredAt,
      },
      [createPersonWebhookChannel(() => t.db)],
    );
    expect(result.status).toBe("published");
  }

  it("pages with the keyset cursor and refuses a bad cursor", async () => {
    const { client, close } = await connectedClient();
    try {
      await call(client, "create_person_webhook_endpoint", {
        personId,
        url: "https://hooks.example.com/a",
      });
      await call(client, "create_person_webhook_endpoint", {
        personId,
        url: "https://hooks.example.com/b",
      });
      // 3 events × 2 endpoints = 6 attempt rows.
      for (let i = 0; i < 3; i += 1) {
        await fanOut(subjectToken, new Date(Date.UTC(2026, 6, 1, 0, i)));
      }

      // Keyset paging: 3 pages of 2, no duplicates, null nextCursor at the end.
      const seen: string[] = [];
      let cursor: string | undefined;
      let pageCount = 0;
      for (;;) {
        const result = await call(client, "list_person_webhook_deliveries", {
          personId,
          limit: 2,
          ...(cursor !== undefined && { cursor }),
        });
        expect(result.isError).toBeUndefined();
        const page = result.structuredContent as {
          deliveries: { id: string }[];
          nextCursor: string | null;
        };
        pageCount += 1;
        for (const entry of page.deliveries) seen.push(entry.id);
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(pageCount).toBe(3);
      expect(new Set(seen).size).toBe(6);

      // A bad cursor uses the standard error envelope.
      const bad = await call(client, "list_person_webhook_deliveries", {
        personId,
        cursor: "garbage!!",
      });
      expect(bad.isError).toBe(true);
      expect(toolErrorEnvelopeOf(bad)).toEqual({
        error: { code: "refused", reason: "invalid_cursor" },
      });
    } finally {
      await close();
    }
  });
});
