import {
  createCandidateProfile,
  organizations,
  orgMemberships,
  persons,
  publishNotification,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listNotificationDeliveriesTool } from "./notification-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, `list_notification_deliveries` exposes the ADR-0068
 * delivery log with keyset pagination, the standard bad-cursor envelope,
 * scope enforcement, and the realm-derived narrowing: a candidate credential
 * reads only its own person's candidate rows (across every organization that notified
 * it), an employer credential only its own organization's. The full tools/list
 * surface is asserted in `server.test.ts` and `apps/backend`'s `app.test.ts`.
 */

const INVALID_CURSOR =
  "invalid cursor: pass a nextCursor returned by a previous list_notification_deliveries " +
  "call with the same other arguments, or omit it to start from the first page";

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let candidateId: string;
let candidateToken: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "notification organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith", summary: "Eight years in SRE." },
    },
  }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
});

function context(
  credential: ToolCredential = { scopes: ["*"], personId: null, realm: "employer" },
): ToolContext {
  return { db: t.db, viewer, credential };
}

async function connectedClient(ctx: ToolContext = context()) {
  return await connectTools([listNotificationDeliveriesTool], ctx);
}

async function call(client: Client, args: Record<string, unknown>): Promise<ToolCallResult> {
  const result = (await client.callTool({
    name: "list_notification_deliveries",
    arguments: args,
  })) as ToolCallResult;
  if (!result.isError) {
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(first(result.content).text)).toEqual(result.structuredContent);
  }
  return result;
}

/** Publish one non-gated `profile_view` delivery at a controlled instant — a row that names no seat. */
async function seedDelivery(input: {
  occurredAt: Date;
  recipientToken?: string;
  organization?: string;
}): Promise<void> {
  const event: NotificationEvent = {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "candidate",
    kind: "profile_view",
    organizationId: input.organization ?? organizationId,
    recipientToken: input.recipientToken ?? crypto.randomUUID(),
    subject: { kind: "organization", ref: organizationId },
    occurredAt: input.occurredAt,
  };
  const result = await publishNotification(t.db, event);
  expect(result.status).toBe("published");
}

describe("list_notification_deliveries", () => {
  it("pages with the keyset cursor and ends with nextCursor: null", async () => {
    const base = new Date("2026-07-01T00:00:00Z");
    for (let i = 0; i < 5; i += 1) {
      await seedDelivery({ occurredAt: new Date(base.getTime() + i * 60_000) });
    }
    const { client, close } = await connectedClient();
    try {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const result = await call(client, { limit: 2, ...(cursor !== undefined && { cursor }) });
        expect(result.isError).toBeUndefined();
        const page = result.structuredContent as {
          deliveries: { id: string; kind: string; occurredAt: string }[];
          nextCursor: string | null;
        };
        for (const entry of page.deliveries) seen.push(entry.id);
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(seen).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
    } finally {
      await close();
    }
  });

  it("refuses a malformed cursor with the refused/invalid_cursor envelope", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, { cursor: "garbage!!" });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe(INVALID_CURSOR);
      expect(toolErrorEnvelopeOf(result)).toEqual({
        error: { code: "refused", reason: "invalid_cursor" },
      });
    } finally {
      await close();
    }
  });

  it("a persona-bound credential sees ONLY the rows addressed to its own person", async () => {
    const when = new Date("2026-07-01T00:00:00Z");
    await seedDelivery({ occurredAt: when, recipientToken: candidateToken });
    await seedDelivery({ occurredAt: when, recipientToken: crypto.randomUUID() });
    const { client, close } = await connectedClient(
      context({ scopes: ["notification:read"], personId: candidateId, realm: "candidate" }),
    );
    try {
      const result = await call(client, {});
      expect(result.isError).toBeUndefined();
      const page = result.structuredContent as {
        deliveries: { id: string }[];
        nextCursor: string | null;
      };
      expect(page.deliveries).toHaveLength(1);
      expect(page.nextCursor).toBeNull();
    } finally {
      await close();
    }
  });

  it("a bound credential whose person is unknown yields an indistinguishable empty page — and refuses a bad cursor identically to a live person (no self-erasure oracle)", async () => {
    await seedDelivery({ occurredAt: new Date("2026-07-01T00:00:00Z") });
    const { client, close } = await connectedClient(
      context({ scopes: ["notification:read"], personId: crypto.randomUUID(), realm: "candidate" }),
    );
    try {
      const result = await call(client, {});
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ deliveries: [], nextCursor: null });
      // The unknown-person path shares the live-person query path: a garbage
      // cursor refuses with the SAME envelope, so response shape never tells
      // a credential whether its own person exists.
      const badCursor = await call(client, { cursor: "garbage!!" });
      expect(badCursor.isError).toBe(true);
      expect(toolErrorEnvelopeOf(badCursor)).toEqual({
        error: { code: "refused", reason: "invalid_cursor" },
      });
    } finally {
      await close();
    }
  });

  it("a candidate credential's rows are NOT narrowed by organization — it sees its own mail from every employer", async () => {
    const when = new Date("2026-07-01T00:00:00Z");
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other employer" }).returning(),
    ).id;
    await seedDelivery({ occurredAt: when, recipientToken: candidateToken });
    await seedDelivery({
      occurredAt: new Date(when.getTime() + 60_000),
      recipientToken: candidateToken,
      organization: otherOrganizationId,
    });
    // Someone else's row from the same second employer stays invisible.
    await seedDelivery({
      occurredAt: when,
      recipientToken: crypto.randomUUID(),
      organization: otherOrganizationId,
    });
    const { client, close } = await connectedClient(
      context({ scopes: ["notification:read"], personId: candidateId, realm: "candidate" }),
    );
    try {
      const result = await call(client, {});
      expect(result.isError).toBeUndefined();
      // Both of the candidate's own rows — the viewer's organization anchor
      // (a synthesized value on a candidate credential) narrows nothing.
      expect((result.structuredContent as { deliveries: unknown[] }).deliveries).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("an employer credential reads ONLY its own organization's deliveries — bound and unbound alike", async () => {
    const when = new Date("2026-07-01T00:00:00Z");
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other employer" }).returning(),
    ).id;
    // Both recipients belong in the organization's feed.
    await seedDelivery({ occurredAt: when, recipientToken: crypto.randomUUID() });
    await seedDelivery({ occurredAt: when, recipientToken: candidateToken });
    // Another organization's rows, including one addressed to the same person.
    await seedDelivery({
      occurredAt: when,
      recipientToken: candidateToken,
      organization: otherOrganizationId,
    });
    await seedDelivery({
      occurredAt: when,
      recipientToken: crypto.randomUUID(),
      organization: otherOrganizationId,
    });

    // The bound credential's person is a member of the organization.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: candidateId, role: "member" });
    for (const personId of [null, candidateId]) {
      const { client, close } = await connectedClient(
        context({ scopes: ["notification:read"], personId, realm: "employer" }),
      );
      try {
        const result = await call(client, {});
        expect(result.isError).toBeUndefined();
        // Two rows, and never the other organization's — the person binding
        // does not change the employer arm's narrowing (ADR-0170).
        expect((result.structuredContent as { deliveries: unknown[] }).deliveries).toHaveLength(2);
      } finally {
        await close();
      }
    }
  });

  it("on a company's connection one page holds the row addressed to the candidate and the row addressed to staff for the same record; the person's connection reads the same delivery as candidate", async () => {
    const when = new Date("2026-07-01T00:00:00Z");
    const staffToken = crypto.randomUUID();
    // One kind, one record, both sides: nothing but addressedTo tells the rows apart.
    for (const [recipientToken, addressedTo] of [
      [candidateToken, "candidate"],
      [staffToken, "staff"],
    ] as const) {
      const result = await publishNotification(t.db, {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        kind: "mutual_interest",
        organizationId,
        recipientToken,
        addressedTo,
        subject: { kind: "person", ref: candidateToken, ownerOrganizationId: organizationId },
        occurredAt: when,
      });
      expect(result.status).toBe("published");
    }
    type Row = Record<string, unknown> & { id: string; addressedTo: string | null };
    const company = await connectedClient(
      context({ scopes: ["notification:read"], personId: null, realm: "employer" }),
    );
    let candidateRow: Row | undefined;
    try {
      const result = await call(company.client, {});
      expect(result.isError).toBeUndefined();
      const page = result.structuredContent as { deliveries: Row[]; nextCursor: string | null };
      expect(page.nextCursor).toBeNull();
      expect(page.deliveries).toHaveLength(2);
      for (const row of page.deliveries) {
        // The whole row: the role of the recipient, and never who it is.
        expect(Object.keys(row).sort()).toEqual([
          "addressedTo",
          "channel",
          "dedupeKey",
          "id",
          "kind",
          "kindMeaning",
          "occurredAt",
          "subjectKind",
          "subjectRef",
        ]);
        expect(row.kind).toBe("mutual_interest");
        expect(row.kindMeaning).toBe("Mutual interest opened a chat or changed its topic.");
        expect(row.subjectRef).toBe(candidateToken);
      }
      expect(page.deliveries.map((row) => row.addressedTo).sort()).toEqual(["candidate", "staff"]);
      candidateRow = page.deliveries.find((row) => row.addressedTo === "candidate");
    } finally {
      await company.close();
    }
    const person = await connectedClient(
      context({ scopes: ["notification:read"], personId: candidateId, realm: "candidate" }),
    );
    try {
      const result = await call(person.client, {});
      expect(result.isError).toBeUndefined();
      const page = result.structuredContent as { deliveries: Row[] };
      // The person's own row only — the same delivery, read in the same role.
      expect(page.deliveries).toEqual([candidateRow]);
    } finally {
      await person.close();
    }
  });

  it("paginates only the person's candidate notices when the same person also receives staff notices", async () => {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: candidateId, role: "member" });
    const second = first(
      await t.db.insert(organizations).values({ name: "other employer" }).returning(),
    ).id;
    const start = new Date("2026-07-01T00:00:00Z");
    const send = async (
      minute: number,
      addressedTo: "candidate" | "staff",
      company = organizationId,
      token = candidateToken,
    ) => {
      const result = await publishNotification(t.db, {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        kind: "mutual_interest",
        organizationId: company,
        recipientToken: token,
        addressedTo,
        subject: { kind: "person", ref: token, ownerOrganizationId: company },
        occurredAt: new Date(start.getTime() + minute * 60_000),
      });
      if (result.status !== "published") throw new Error(result.status);
      return {
        id: first(result.deliveries).id,
        addressedTo,
        kindMeaning: "Mutual interest opened a chat or changed its topic.",
      };
    };
    // Place a staff row before, between and after the two visible rows.
    await send(-1, "candidate", second);
    const oldest = await send(0, "staff");
    const firstJob = await send(1, "candidate", second);
    const middle = await send(2, "staff");
    const nextJob = await send(3, "candidate");
    const newest = await send(4, "staff");
    await send(5, "candidate", second, crypto.randomUUID());
    await seedDelivery({ occurredAt: start, recipientToken: candidateToken });

    const filter = { kind: "mutual_interest", since: start.toISOString() };
    const person = await connectedClient(
      context({ scopes: ["notification:read"], personId: candidateId, realm: "candidate" }),
    );
    try {
      const head = await call(person.client, { ...filter, limit: 1 });
      expect(head.structuredContent).toMatchObject({
        deliveries: [nextJob],
        nextCursor: expect.any(String),
      });
      const tail = await call(person.client, {
        ...filter,
        limit: 1,
        cursor: head.structuredContent?.nextCursor,
      });
      expect(tail.structuredContent).toMatchObject({ deliveries: [firstJob], nextCursor: null });
    } finally {
      await person.close();
    }
    const company = await connectedClient(
      context({ scopes: ["notification:read"], personId: candidateId, realm: "employer" }),
    );
    try {
      const page = await call(company.client, filter);
      expect(page.structuredContent).toMatchObject({
        deliveries: [newest, nextJob, middle, oldest],
        nextCursor: null,
      });
    } finally {
      await company.close();
    }
  });

  it("only the company sees a row with no recorded side, with addressedTo: null", async () => {
    // The row as an earlier release wrote it: no value in the column.
    await t.db.execute(sql`
      INSERT INTO notification_deliveries
        (provenance, occurred_at, organization_id, recipient_token, kind, channel, subject_kind, subject_ref)
      VALUES
        ('observed', '2026-07-01T00:00:00Z', ${organizationId}, ${candidateToken}, 'profile_view', 'in_app', 'organization', ${organizationId})
    `);
    for (const credential of [
      { scopes: ["notification:read"], personId: null, realm: "employer" },
      { scopes: ["notification:read"], personId: candidateId, realm: "candidate" },
    ] satisfies ToolCredential[]) {
      const { client, close } = await connectedClient(context(credential));
      try {
        const result = await call(client, {});
        expect(result.isError, credential.realm).toBeUndefined();
        if (credential.realm === "candidate") {
          expect(result.structuredContent).toEqual({ deliveries: [], nextCursor: null });
          continue;
        }
        const page = result.structuredContent as { deliveries: Record<string, unknown>[] };
        expect(page.deliveries, credential.realm).toHaveLength(1);
        expect(page.deliveries[0], credential.realm).toMatchObject({
          kind: "profile_view",
          kindMeaning: "A company viewed the candidate's profile.",
          addressedTo: null,
        });
        expect(Object.keys(page.deliveries[0] ?? {}), credential.realm).toContain("addressedTo");
      } finally {
        await close();
      }
    }
  });

  it("kind and since filters pass through; an unbound service key reads the organization-wide stream", async () => {
    const early = new Date("2026-07-01T00:00:00Z");
    const late = new Date("2026-07-02T00:00:00Z");
    await seedDelivery({ occurredAt: early });
    await seedDelivery({ occurredAt: late });
    const { client, close } = await connectedClient(
      context({ scopes: ["notification:read"], personId: null, realm: "employer" }),
    );
    try {
      const all = await call(client, {});
      expect((all.structuredContent as { deliveries: unknown[] }).deliveries).toHaveLength(2);
      const since = await call(client, { since: late.toISOString() });
      expect((since.structuredContent as { deliveries: unknown[] }).deliveries).toHaveLength(1);
      const kind = await call(client, { kind: "job_published" });
      expect((kind.structuredContent as { deliveries: unknown[] }).deliveries).toHaveLength(0);
      // An offset-bearing `since` filters by the denoted instant:
      // 2026-07-02T09:00:00+09:00 is 2026-07-02T00:00:00Z, so the late row
      // (at that instant) is included and the early one is not.
      const jstSince = await call(client, { since: "2026-07-02T09:00:00+09:00" });
      expect((jstSince.structuredContent as { deliveries: unknown[] }).deliveries).toHaveLength(1);
    } finally {
      await close();
    }
  });
});
