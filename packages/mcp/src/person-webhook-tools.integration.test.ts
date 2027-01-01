import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClients,
  candidateAuthUsers,
  hashOAuthToken,
  createPersonWebhookChannel,
  organizations,
  personWebhookDeliveries,
  personWebhookEndpoints,
  persons,
  publishNotification,
  signWebhookPayload,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { deliverPersonWebhook } from "@matchwire/jobs";
import {
  CANDIDATE_NOTIFICATION_RECIPIENT_KINDS,
  DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS,
  NOTIFICATION_EVENT_VERSION,
  type NotificationKind,
  personWebhookEventPayloadSchema,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { resolveViewerContext, toolCredentialOf } from "./auth";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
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
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the person-webhook WRITE surface preserves show-once
 * secrets across the whole lifecycle and carries the choke points' guard
 * refusals (SSRF, empty patch, no-oracle endpoint_not_found) to the wire; the
 * duplicate-URL rule is the choke point's, held in
 * `packages/db/src/person-webhook-endpoints.integration.test.ts`. The
 * attempt-log read lives in `person-webhook-deliveries.integration.test.ts`;
 * the scope and persona-binding walls every tool shares in
 * `credential-enforcement.integration.test.ts`; registry-wide
 * realm/scope/subject facts in `tool-scope.test.ts`; the wire surface in
 * `server.test.ts`.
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

async function seedOtherPerson() {
  return first(
    await t.db
      .insert(persons)
      .values({ name: "Hana Different", resume: resume as never })
      .returning(),
  );
}

function context(
  credential: ToolCredential = { scopes: ["*"], personId, realm: "candidate" },
): ToolContext {
  return {
    db: t.db,
    viewer,
    // The candidate face: every test in this file runs as the person's own
    // credential, the only thing these writes are decided by.
    credential,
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

/** One call under a credential bound to the person it names — any person, unknown ones included. */
async function callAs(
  name: string,
  args: Record<string, unknown> & { personId: string },
): Promise<ToolCallResult> {
  const { client, close } = await connectedClient(
    context({ scopes: ["*"], personId: args.personId, realm: "candidate" }),
  );
  try {
    return await call(client, name, args);
  } finally {
    await close();
  }
}

async function endpointRows() {
  return await t.db.select().from(personWebhookEndpoints);
}

describe("the connection that registers an endpoint", () => {
  it("stores the credential's OAuth client on the row, and none for a credential without one", async () => {
    const user = first(
      await t.db
        .insert(candidateAuthUsers)
        .values({
          name: "Candidate",
          email: "candidate@example.com",
          personId,
        })
        .returning(),
    );
    const clientId = "client-of-the-app";
    await t.db
      .insert(candidateAuthOauthClients)
      .values({ clientId, redirectUris: ["https://app.example/cb"] });
    const secret = crypto.randomUUID();
    const token = first(
      await t.db
        .insert(candidateAuthOauthAccessTokens)
        .values({
          token: hashOAuthToken(secret),
          clientId,
          userId: user.id,
          scopes: ["notification:write"],
          expiresAt: new Date(Date.now() + 60_000),
        })
        .returning(),
    );
    const resolved = await resolveViewerContext(t.db, secret, "candidate");
    if (!resolved) throw new Error("expected a live candidate connection");
    const connection = await connectedClient({
      db: t.db,
      viewer: resolved.viewer,
      credential: toolCredentialOf(resolved),
    });
    const clientless = await connectedClient();
    try {
      const viaConnection = await call(connection.client, "create_person_webhook_endpoint", {
        personId,
        url: "https://hooks.example.com/via-connection",
      });
      const viaNone = await call(clientless.client, "create_person_webhook_endpoint", {
        personId,
        url: "https://hooks.example.com/via-none",
      });
      expect(viaConnection.isError).toBeUndefined();
      expect(viaNone.isError).toBeUndefined();
      // The registrant is the server's record: no tool output names it.
      expect(JSON.stringify(viaConnection)).not.toContain(clientId);
      expect(JSON.stringify(viaConnection)).not.toContain(token.id);
      expect(JSON.stringify(viaConnection)).not.toContain(secret);
      expect((await endpointRows()).map((row) => [row.url, row.registeredClientId]).sort()).toEqual(
        [
          ["https://hooks.example.com/via-connection", clientId],
          ["https://hooks.example.com/via-none", null],
        ],
      );

      // Settings owns disconnection and cleanup. Here the resolved context
      // outlives its token, so the tool must refuse a second registration.
      await t.db
        .update(candidateAuthOauthAccessTokens)
        .set({ revoked: new Date() })
        .where(eq(candidateAuthOauthAccessTokens.id, token.id));
      const refused = await call(connection.client, "create_person_webhook_endpoint", {
        personId,
        url: "https://hooks.example.com/after-revocation",
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toEqual({
        error: { code: "refused", reason: "connection_inactive" },
      });
      const wire = JSON.stringify(refused);
      for (const value of [clientId, token.id, secret, "mw_whsec_"])
        expect(wire).not.toContain(value);
    } finally {
      await connection.close();
      await clientless.close();
    }
    expect((await endpointRows()).map((row) => row.url).sort()).toEqual([
      "https://hooks.example.com/via-connection",
      "https://hooks.example.com/via-none",
    ]);
  });
});

describe("lifecycle + show-once", () => {
  it("create returns the secret ONCE; list and update never include it; rotate mints a fresh one; delete removes the row", async () => {
    const { client, close } = await connectedClient();
    try {
      const created = await call(client, "create_person_webhook_endpoint", {
        personId,
        url: "https://hooks.example.com/matchwire",
        kinds: ["interview_schedule_updated"],
      });
      expect(created.isError).toBeUndefined();
      const createdContent = created.structuredContent as {
        endpoint: Record<string, unknown>;
        secret: string;
      };
      expect(createdContent.secret).toMatch(/^mw_whsec_/);
      expect("secret" in createdContent.endpoint).toBe(false);
      expect(createdContent.endpoint.personId).toBe(personId);
      expect(createdContent.endpoint.kinds).toEqual(["interview_schedule_updated"]);
      const endpointId = createdContent.endpoint.id as string;

      const listed = await call(client, "list_person_webhook_endpoints", { personId });
      const listedContent = listed.structuredContent as { endpoints: Record<string, unknown>[] };
      expect(listedContent.endpoints).toHaveLength(1);
      expect("secret" in (listedContent.endpoints[0] ?? {})).toBe(false);

      const updated = await call(client, "update_person_webhook_endpoint", {
        personId,
        endpointId,
        active: false,
        kinds: null,
      });
      expect(updated.isError).toBeUndefined();
      const updatedContent = updated.structuredContent as { endpoint: Record<string, unknown> };
      expect(updatedContent.endpoint.active).toBe(false);
      expect(updatedContent.endpoint.kinds).toBeNull();
      expect("secret" in updatedContent.endpoint).toBe(false);

      const rotated = await call(client, "rotate_person_webhook_endpoint_secret", {
        personId,
        endpointId,
      });
      const rotatedContent = rotated.structuredContent as {
        endpoint: Record<string, unknown>;
        secret: string;
      };
      expect(rotatedContent.secret).toMatch(/^mw_whsec_/);
      expect(rotatedContent.secret).not.toBe(createdContent.secret);
      expect("secret" in rotatedContent.endpoint).toBe(false);

      const deleted = await call(client, "delete_person_webhook_endpoint", {
        personId,
        endpointId,
      });
      expect(deleted.structuredContent).toEqual({ deleted: true, endpointId });
      expect(await endpointRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("list_person_webhook_endpoints walks pages by cursor and refuses a bad cursor", async () => {
    const { client, close } = await connectedClient();
    try {
      for (const path of ["a", "b", "c"]) {
        await call(client, "create_person_webhook_endpoint", {
          personId,
          url: `https://hooks.example.com/${path}`,
        });
      }
      const callList = (args: Record<string, unknown>) =>
        call(client, "list_person_webhook_endpoints", { personId, ...args });
      await expectPagedWalk({
        call: callList,
        itemsField: "endpoints",
        keyOf: (entry) => (entry as { id: string }).id,
        expectTotal: 3,
      });
      await expectInvalidCursorRefusal(callList, "list_person_webhook_endpoints");
    } finally {
      await close();
    }
  });
});

describe("personal webhook filters saved before counter_request_received left the choices", () => {
  it.each([
    { kinds: ["counter_request_received"], replacement: ["message_received"] },
    { kinds: ["mutual_interest", "counter_request_received"], replacement: null },
  ] satisfies { kinds: NotificationKind[]; replacement: NotificationKind[] | null }[])(
    "preserves $kinds until the person explicitly replaces or clears the filter",
    async ({ kinds, replacement }) => {
      // The current writer rejects these filters, so seed a row from the former contract.
      const { id } = first(
        await t.db
          .insert(personWebhookEndpoints)
          .values({
            personId,
            url: "https://hooks.example.com/original",
            secret: "mw_whsec_original",
            kinds,
          })
          .returning(),
      );
      const { client, close } = await connectedClient();
      const target = { personId, endpointId: id };
      const update = (patch: Record<string, unknown>) =>
        call(client, "update_person_webhook_endpoint", { ...target, ...patch });
      try {
        const listed = await call(client, "list_person_webhook_endpoints", { personId });
        expect(listed.structuredContent).toMatchObject({ endpoints: [{ id, kinds }] });

        const rotated = await call(client, "rotate_person_webhook_endpoint_secret", target);
        expect(rotated.structuredContent).toMatchObject({ endpoint: { id, kinds } });
        expect(first(await endpointRows()).kinds).toEqual(kinds);

        const url = "https://hooks.example.com/changed";
        const patched = await update({ url, active: false });
        const saved = { id, url, active: false, kinds };
        expect(patched.structuredContent).toMatchObject({ endpoint: saved });
        expect(first(await endpointRows())).toMatchObject(saved);

        const rejected = await update({ active: true, kinds });
        expect(rejected.isError).toBe(true);
        expect(rejected.content[0]?.text).toContain("kind_not_candidate_receivable");
        expect(first(await endpointRows())).toMatchObject(saved);

        const changed = await update({ kinds: replacement });
        expect(changed.structuredContent).toMatchObject({ endpoint: { id, kinds: replacement } });
        expect(first(await endpointRows()).kinds).toEqual(replacement);
      } finally {
        await close();
      }
    },
  );
});

describe("guard refusals (zero writes)", () => {
  it("refuses an SSRF-refused URL with the refused/invalid_url envelope and writes nothing", async () => {
    const { client, close } = await connectedClient();
    try {
      for (const [url, urlGuard] of [
        ["http://hooks.example.com/x", "not_https"],
        ["https://127.0.0.1/x", "private_address"],
      ] as const) {
        const result = await call(client, "create_person_webhook_endpoint", { personId, url });
        expect(result.isError).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toEqual({
          error: { code: "refused", reason: "invalid_url", details: { urlGuard } },
        });
      }
      expect(await endpointRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("an empty patch refuses refused/empty_patch and writes nothing", async () => {
    const { client, close } = await connectedClient();
    try {
      const created = await call(client, "create_person_webhook_endpoint", {
        personId,
        url: "https://hooks.example.com/a",
      });
      const endpointId = (created.structuredContent as { endpoint: { id: string } }).endpoint.id;
      const empty = await call(client, "update_person_webhook_endpoint", { personId, endpointId });
      expect(empty.isError).toBe(true);
      expect(toolErrorEnvelopeOf(empty)).toEqual({
        error: { code: "refused", reason: "empty_patch" },
      });
    } finally {
      await close();
    }
  });

  it("nonexistent and ANOTHER PERSON's endpoints refuse byte-identically with not_found (no oracle), zero writes", async () => {
    const other = await seedOtherPerson();
    const { client, close } = await connectedClient();
    try {
      const created = await callAs("create_person_webhook_endpoint", {
        personId: other.id,
        url: "https://hooks.example.com/theirs",
      });
      const foreignId = (created.structuredContent as { endpoint: { id: string } }).endpoint.id;
      for (const name of [
        "update_person_webhook_endpoint",
        "rotate_person_webhook_endpoint_secret",
        "delete_person_webhook_endpoint",
      ]) {
        const args = name === "update_person_webhook_endpoint" ? { active: false } : {};
        const foreign = await call(client, name, { personId, endpointId: foreignId, ...args });
        const nonexistent = await call(client, name, {
          personId,
          endpointId: crypto.randomUUID(),
          ...args,
        });
        for (const result of [foreign, nonexistent]) {
          expect(result.isError, name).toBe(true);
          expect(toolErrorEnvelopeOf(result)).toEqual({ error: { code: "not_found" } });
        }
        // Byte-identical text: foreign and nonexistent are indistinguishable.
        expect(foreign.content[0]?.text).toBe(nonexistent.content[0]?.text);
      }
      // The foreign endpoint is untouched (still active, still present).
      const rows = await endpointRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.active).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("webhook registration through delivery and attempt history", () => {
  it("registration, notification capture and personal fan-out produce a delivered attempt in list_person_webhook_deliveries after deliverPersonWebhook returns 200", async () => {
    const { client, close } = await connectedClient();
    try {
      // 1. Registration: the person's credential registers the endpoint immediately.
      //    keep the show-once secret.
      const created = await call(client, "create_person_webhook_endpoint", {
        personId,
        url: "https://hooks.example.com/agent",
      });
      expect(created.isError).toBeUndefined();
      const { endpoint, secret } = created.structuredContent as {
        endpoint: { id: string; url: string };
        secret: string;
      };
      expect(await endpointRows()).toHaveLength(1);

      // 2. Capture and fan out to personal channels: a candidate-receivable kind
      //    published through the real choke path writes the capture row and
      //    the endpoint's attempt row.
      const kind = "interview_schedule_updated";
      expect(CANDIDATE_NOTIFICATION_RECIPIENT_KINDS).toContain(kind);
      const published = await publishNotification(
        t.db,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          addressedTo: "candidate",
          kind,
          organizationId,
          recipientToken: subjectToken,
          subject: { kind: "candidacy", ref: crypto.randomUUID() },
          occurredAt: new Date(),
        },
        [createPersonWebhookChannel(() => t.db)],
      );
      expect(published.status).toBe("published");
      const attempts = await t.db.select().from(personWebhookDeliveries);
      expect(attempts).toHaveLength(1);
      expect(first(attempts).endpointId).toBe(endpoint.id);
      expect(first(attempts).status).toBe("pending");

      // 3. Delivery: capture the outgoing payload with an injected POST.
      const posts: { url: string; headers: Record<string, string>; body: string }[] = [];
      await deliverPersonWebhook(
        t.db,
        { personWebhookDeliveryId: first(attempts).id },
        {
          post: async (url, init) => {
            posts.push({ url, headers: init.headers, body: init.body });
            return { status: 200 };
          },
          attempt: 1,
          maxAttempts: DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS,
        },
      );
      expect(posts).toHaveLength(1);
      const [post] = posts;
      if (post === undefined) throw new Error("no POST captured");
      expect(post.url).toBe(endpoint.url);
      // The thin person-axis payload: parse-gated, recipient-pinned, and
      // carrying NO jobId key at all (the 1.0.0 contract difference).
      const payload = personWebhookEventPayloadSchema.parse(JSON.parse(post.body));
      expect(payload.kind).toBe(kind);
      expect(payload.recipientToken).toBe(subjectToken);
      expect(Object.hasOwn(JSON.parse(post.body) as object, "jobId")).toBe(false);
      // The signature verifies against the show-once secret from step 1.
      const header = post.headers["Matchwire-Signature"];
      const timestamp = /^t=(\d+),v1=/.exec(header ?? "")?.[1];
      if (header === undefined || timestamp === undefined) {
        throw new Error("signature header missing");
      }
      expect(signWebhookPayload(secret, Number(timestamp), post.body)).toBe(header);

      // 4. Inspection: the read tool reports the delivered attempt.
      const listed = await call(client, "list_person_webhook_deliveries", { personId });
      expect(listed.isError).toBeUndefined();
      const page = listed.structuredContent as {
        deliveries: {
          id: string;
          endpointId: string;
          status: string;
          lastStatusCode: number | null;
        }[];
      };
      expect(page.deliveries).toHaveLength(1);
      expect(page.deliveries[0]).toMatchObject({
        id: first(attempts).id,
        endpointId: endpoint.id,
        status: "succeeded",
        lastStatusCode: 200,
      });
    } finally {
      await close();
    }
  });
});
