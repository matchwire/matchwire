import type { NotificationKindContribution } from "@matchwire/edition";
import { resetEditionState } from "@matchwire/edition/testing";
import { createMcpServer } from "@matchwire/mcp";
import {
  addedNotificationKindDisplayNames,
  CORE_NOTIFICATION_KINDS,
  type NotificationKindAddition,
  notificationEventSchema,
  notificationKinds,
  NOTIFICATION_EVENT_VERSION,
} from "@matchwire/schema";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it, vi } from "vitest";

vi.mock("@sentry/node", () => ({
  captureException: vi.fn(() => "event-id"),
  captureMessage: vi.fn(() => "event-id"),
}));
// The tool registry reads the database handle when a tool runs; listing reads none.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));

import { bootEdition } from "./edition-boot";

/**
 * A boot whose EE module adds a notification kind: `bootEdition()` takes the
 * bundle in, and from then on the vocabulary, the seam's input contract and
 * the MCP surface carry the kind. The additions are fixed from the first read
 * on, so this state has a file of its own; the boots that add nothing — and
 * the bundle the vocabulary refuses — are pinned in ./edition-boot.test.ts.
 */

const FIXTURE_URL = new URL("./testing/edition-notification-kinds-fixture.mjs", import.meta.url)
  .href;

const CALLER = {
  viewer: {
    organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  },
  scopes: ["*"],
  personId: null,
  realm: "employer",
} as const;

type JsonSchema = {
  enum?: string[];
  description?: string;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
};

/** The wire-level `tools/list` of one face, by tool name. */
async function listedTools(
  realm: "employer" | "candidate",
): Promise<Map<string, { inputSchema: JsonSchema; outputSchema?: JsonSchema }>> {
  const server = createMcpServer({ ...CALLER, scopes: [...CALLER.scopes], realm });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const tools: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor === undefined ? undefined : { cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return new Map(tools.map((tool) => [tool.name, tool as never]));
  } finally {
    await client.close();
  }
}

/** The one schema under `schema` that is an enum of notification kinds. */
function kindEnumOf(schema: JsonSchema | undefined): string[] {
  if (schema === undefined) throw new Error("no schema where a kind enum was expected");
  if (schema.enum !== undefined) return schema.enum;
  if (schema.items !== undefined) return kindEnumOf(schema.items);
  const withEnum = schema.anyOf?.find((arm) => arm.enum !== undefined || arm.items !== undefined);
  return kindEnumOf(withEnum);
}

let infoSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  resetEditionState();
  vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
  infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  await bootEdition();
});

afterAll(() => {
  resetEditionState();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("bootEdition with a module that adds a notification kind", () => {
  it("boots as usual and the vocabulary carries the kind after the core ones", () => {
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
      "edition: ee — @matchwire/backend-notification-kinds-fixture v1.2.3",
    );
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS, "test_ee_kind"]);
    expect(addedNotificationKindDisplayNames("ja")).toEqual({ test_ee_kind: "test-ee kind (ja)" });
  });

  it("the seam's input contract takes an event of the kind", () => {
    const event = {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "staff",
      kind: "test_ee_kind",
      organizationId: crypto.randomUUID(),
      recipientToken: crypto.randomUUID(),
      subject: { kind: "job", ref: crypto.randomUUID() },
      occurredAt: new Date(),
    };
    expect(notificationEventSchema.safeParse(event).success).toBe(true);
  });

  it("tools/list carries the kind in the delivery log's input and output and in the job webhook tools, and in no person-webhook tool", async () => {
    const tools = await listedTools("employer");
    const deliveries = tools.get("list_notification_deliveries");
    const candidateTools = await listedTools("candidate");
    for (const listing of [tools, candidateTools]) {
      const feed = listing.get("list_notification_deliveries");
      const fields = feed?.outputSchema?.properties?.deliveries?.items?.properties;
      const kinds = [...CORE_NOTIFICATION_KINDS, "test_ee_kind"];
      expect(kindEnumOf(feed?.inputSchema.properties?.kind)).toEqual(kinds);
      expect(kindEnumOf(fields?.kind)).toEqual(kinds);
      expect(fields?.kind?.description).toContain("kindMeaning");
      expect(fields?.kind?.description).not.toContain("test_ee_kind");
      expect(fields?.kindMeaning).toBeDefined();
    }
    expect(deliveries?.inputSchema.properties?.kind?.description).toBeDefined();

    /** The tools of one face whose listing names the kind anywhere. */
    const carrying = (listing: typeof tools): string[] =>
      [...listing]
        .filter(([, tool]) => JSON.stringify(tool).includes("test_ee_kind"))
        .map(([name]) => name)
        .sort();
    expect(carrying(tools)).toEqual(["list_notification_deliveries"]);

    // The candidate face: the delivery log is the one tool that names the
    // kind, and the person-webhook tools — listed on this face — do not.
    const personWebhookTools = [...candidateTools.keys()].filter((name) =>
      /person_webhook/.test(name),
    );
    expect(personWebhookTools.length).toBeGreaterThan(0);
    expect(carrying(candidateTools)).toEqual(["list_notification_deliveries"]);
  });

  it("a second boot of the same module changes nothing", async () => {
    await expect(bootEdition()).resolves.toBeUndefined();
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS, "test_ee_kind"]);
  });
});

describe("the slot's entry type and the vocabulary's", () => {
  it("are the same fields: every entry the vocabulary accepts is a slot entry", () => {
    // Type-level only: the backend's typecheck fails here when the two drift apart.
    expectTypeOf<keyof NotificationKindContribution>().toEqualTypeOf<
      keyof NotificationKindAddition
    >();
    expectTypeOf<NotificationKindAddition>().toExtend<NotificationKindContribution>();
  });
});
