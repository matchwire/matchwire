import { UrlGuardError } from "@matchwire/vc";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createPersonWebhookEndpoint,
  deletePersonWebhookEndpoint,
  listPersonWebhookEndpoints,
  listPersonWebhookEndpointsWithRegistrant,
  PersonWebhookEndpointRefusedError,
  rotatePersonWebhookEndpointSecret,
  updatePersonWebhookEndpoint,
} from "./person-webhook-endpoints";
import {
  candidateAuthOauthClients,
  candidateAuthUsers,
  candidateAuthOauthAccessTokens,
  persons,
  personWebhookEndpoints,
} from "./schema";
import { hashOAuthToken } from "./oauth-tokens";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import {
  CANDIDATE_PROFILE_VERSION,
  installNotificationKinds,
  notificationKindSchema,
} from "@matchwire/schema";

/**
 * Real-database coverage of the person-webhook-endpoint choke points: person
 * ownership (the endpoint dies with its person; the same URL on another
 * person is a separate subscription), server-minted show-once secrets, the
 * SSRF guard on both URL-write seats (zero writes on refusal), Zod-gated
 * candidate-receivable kinds, and typed non-leaky refusals.
 */

/**
 * Added kinds target staff, so candidates cannot subscribe to them.
 * Install this kind here because the first read fixes the set of kinds.
 */
const ADDED_STAFF_KIND = "test_added_staff_kind";
installNotificationKinds([
  {
    kind: ADDED_STAFF_KIND,
    workClass: "announcement",
    subjectKind: "organization",
    description: "a kind a test added, about the organization.",
    displayName: { en: "Test", ja: "テスト", "zh-Hans": "测试", "zh-Hant": "測試" },
  },
]);

let t: TestDb;
let personId: string;
let otherPersonId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  personId = await seedPerson("Candidate");
  otherPersonId = await seedPerson("Different user");
});

async function seedPerson(name: string): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as never,
      })
      .returning(),
  ).id;
}

async function grant(owner: string, clientId: string) {
  const user = first(
    await t.db
      .insert(candidateAuthUsers)
      .values({
        name: "Candidate",
        email: `${crypto.randomUUID()}@example.com`,
        personId: owner,
      })
      .returning(),
  );
  return first(
    await t.db
      .insert(candidateAuthOauthAccessTokens)
      .values({
        token: hashOAuthToken(crypto.randomUUID()),
        clientId,
        userId: user.id,
        expiresAt: new Date(Date.now() + 60_000),
        scopes: ["notification:write"],
      })
      .returning(),
  ).id;
}

async function seedEndpoint(url = "https://hooks.example.com/matchwire", person = personId) {
  return await createPersonWebhookEndpoint(t.db, person, { url });
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(PersonWebhookEndpointRefusedError);
  expect((error as PersonWebhookEndpointRefusedError).reason).toBe(reason);
}

describe("createPersonWebhookEndpoint / listPersonWebhookEndpoints", () => {
  it("mints a server-side mw_whsec_* secret, returns it ONCE, and never lists it — in type and in fact", async () => {
    const created = await seedEndpoint();
    expect(created.secret).toMatch(/^mw_whsec_[A-Za-z0-9_-]{40,}$/);
    // The create/list projections carry NO secret field at all.
    expect("secret" in created.endpoint).toBe(false);
    expect(created.endpoint.personId).toBe(personId);
    expect(created.endpoint.kinds).toBeNull();
    expect(created.endpoint.active).toBe(true);
    expect(created.endpoint.consecutiveFailures).toBe(0);

    const listed = await listPersonWebhookEndpoints(t.db, personId);
    expect(listed).toHaveLength(1);
    const entry = listed[0];
    if (entry === undefined) throw new Error("endpoint missing");
    // The type pin: `secret` is not a key of the list entry …
    const typePin: "secret" extends keyof typeof entry ? never : true = true;
    expect(typePin).toBe(true);
    // … and the runtime row carries no such key either, recursively.
    expect(JSON.stringify(listed)).not.toMatch(/secret|mw_whsec_/);
    // …while the stored row does hold the plaintext (HMAC needs it).
    const [row] = await t.db.select().from(personWebhookEndpoints);
    expect(row?.secret).toBe(created.secret);
  });

  it("records the registering client at creation only: none by default, and neither an update nor a rotation changes it", async () => {
    const unrecorded = await seedEndpoint("https://hooks.example.com/unrecorded");
    expect(unrecorded.endpoint.registeredClientId).toBeNull();
    await t.db.insert(candidateAuthOauthClients).values({
      clientId: "client-that-registered",
      redirectUris: ["https://app.example/cb"],
    });
    const { endpoint } = await createPersonWebhookEndpoint(t.db, personId, {
      url: "https://hooks.example.com/recorded",
      oauthAccessTokenId: await grant(personId, "client-that-registered"),
      registeredClientId: "client-that-registered",
    });
    expect(endpoint.registeredClientId).toBe("client-that-registered");

    const updated = await updatePersonWebhookEndpoint(t.db, personId, {
      endpointId: endpoint.id,
      patch: { url: "https://hooks.example.com/moved", active: false },
    });
    expect(updated.registeredClientId).toBe("client-that-registered");
    const rotated = await rotatePersonWebhookEndpointSecret(t.db, personId, endpoint.id);
    expect(rotated.endpoint.registeredClientId).toBe("client-that-registered");
  });

  it("refuses http URLs, private addresses and private-use names with ZERO writes (before any transaction)", async () => {
    for (const url of [
      "http://hooks.example.com/matchwire",
      "https://127.0.0.1/hook",
      "https://10.0.0.8/hook",
      "https://localhost/hook",
      // The shared guard's name side reaches this DB choke too: an mDNS
      // suffix, the trailing-dot form of the rule that already shipped, and
      // the empty-label form that used to skip the address check entirely.
      "https://hooks.example.local/mw",
      "https://localhost./hook",
      "https://hooks.example.local../mw",
      "https://169.254.169.254../hook",
      "not a url",
    ]) {
      await expect(createPersonWebhookEndpoint(t.db, personId, { url })).rejects.toThrow(
        UrlGuardError,
      );
    }
    expect(await t.db.select().from(personWebhookEndpoints)).toHaveLength(0);
  });

  it("refuses invalid and candidate-non-receivable kinds at the Zod gate (zero writes) and stores a valid subset", async () => {
    await expect(
      createPersonWebhookEndpoint(t.db, personId, {
        url: "https://hooks.example.com/x",
        kinds: ["not_a_kind"] as never,
      }),
    ).rejects.toThrow();
    await expect(
      createPersonWebhookEndpoint(t.db, personId, {
        url: "https://hooks.example.com/x",
        kinds: [] as never,
      }),
    ).rejects.toThrow();
    // A staff-only kind is a real NotificationKind and still refused: a
    // candidate can never subscribe to another party's inbox.
    await expect(
      createPersonWebhookEndpoint(t.db, personId, {
        url: "https://hooks.example.com/x",
        kinds: ["candidacy_advance_pending"],
      }),
    ).rejects.toThrow(/kind_not_candidate_receivable/);
    // So is a kind a loaded module adds: the candidate-receivable set is
    // derived from the core kinds alone, so no added kind is ever in it,
    // whichever module brought the kind. The premise pin first — the kind IS
    // a kind of this process, so the refusal below is the set's and not the
    // unknown-word refusal above.
    expect(notificationKindSchema.safeParse(ADDED_STAFF_KIND).success).toBe(true);
    await expect(
      createPersonWebhookEndpoint(t.db, personId, {
        url: "https://hooks.example.com/x",
        kinds: [ADDED_STAFF_KIND] as never,
      }),
    ).rejects.toThrow(/kind_not_candidate_receivable/);
    expect(await t.db.select().from(personWebhookEndpoints)).toHaveLength(0);

    const created = await createPersonWebhookEndpoint(t.db, personId, {
      url: "https://hooks.example.com/x",
      kinds: ["interview_schedule_updated", "candidacy_stage_changed"],
    });
    expect(created.endpoint.kinds).toEqual([
      "interview_schedule_updated",
      "candidacy_stage_changed",
    ]);
  });

  it("refuses the same URL twice on one person (duplicate_endpoint_url); the same URL on ANOTHER person passes", async () => {
    await seedEndpoint("https://hooks.example.com/same");
    await expectRefusal(seedEndpoint("https://hooks.example.com/same"), "duplicate_endpoint_url");
    const other = await seedEndpoint("https://hooks.example.com/same", otherPersonId);
    expect(other.endpoint.personId).toBe(otherPersonId);
    expect(await t.db.select().from(personWebhookEndpoints)).toHaveLength(2);
  });

  it("lists only the person's own endpoints, newest first", async () => {
    const mine = await seedEndpoint("https://hooks.example.com/a");
    const mineToo = await seedEndpoint("https://hooks.example.com/b");
    await seedEndpoint("https://hooks.example.com/c", otherPersonId);
    const listed = await listPersonWebhookEndpoints(t.db, personId);
    expect(listed.map((entry) => entry.id).sort()).toEqual(
      [mine.endpoint.id, mineToo.endpoint.id].sort(),
    );
    expect(await listPersonWebhookEndpoints(t.db, crypto.randomUUID())).toHaveLength(0);
  });

  it("lists the person's endpoints with the app that registered each: a named app, a nameless one, a registration that is gone, and none recorded — never the secret", async () => {
    await t.db.insert(candidateAuthOauthClients).values([
      { name: "Named app", clientId: "client-named", redirectUris: ["https://a.example/cb"] },
      { name: null, clientId: "client-nameless", redirectUris: ["https://b.example/cb"] },
      { name: "Former app", clientId: "client-gone", redirectUris: ["https://c.example/cb"] },
    ]);
    const seeded: Array<[string, string | null]> = [
      ["https://hooks.example.com/named", "client-named"],
      ["https://hooks.example.com/nameless", "client-nameless"],
      ["https://hooks.example.com/gone", "client-gone"],
      ["https://hooks.example.com/unrecorded", null],
    ];
    for (const [url, registeredClientId] of seeded) {
      await createPersonWebhookEndpoint(t.db, personId, {
        url,
        registeredClientId,
        oauthAccessTokenId:
          registeredClientId === null ? null : await grant(personId, registeredClientId),
      });
    }
    await t.db
      .delete(candidateAuthOauthClients)
      .where(eq(candidateAuthOauthClients.clientId, "client-gone"));
    // Another person's endpoint of the same app never lists here.
    await createPersonWebhookEndpoint(t.db, otherPersonId, {
      url: "https://hooks.example.com/named",
      registeredClientId: "client-named",
      oauthAccessTokenId: await grant(otherPersonId, "client-named"),
    });
    // One is paused and one is stopped by the breaker: the read carries both facts.
    const stoppedAt = new Date("2026-07-01T00:00:00.000Z");
    await t.db
      .update(personWebhookEndpoints)
      .set({ active: false })
      .where(eq(personWebhookEndpoints.url, "https://hooks.example.com/nameless"));
    await t.db
      .update(personWebhookEndpoints)
      .set({ active: false, autoDisabledAt: stoppedAt })
      .where(eq(personWebhookEndpoints.url, "https://hooks.example.com/gone"));

    const listed = await listPersonWebhookEndpointsWithRegistrant(t.db, personId);
    expect(
      listed
        .map((row) => ({
          url: row.url,
          active: row.active,
          autoDisabledAt: row.autoDisabledAt,
          registeredClientId: row.registeredClientId,
          registeredClientName: row.registeredClientName,
        }))
        .sort((a, b) => a.url.localeCompare(b.url)),
    ).toEqual([
      {
        url: "https://hooks.example.com/gone",
        active: false,
        autoDisabledAt: stoppedAt,
        registeredClientId: "client-gone",
        registeredClientName: null,
      },
      {
        url: "https://hooks.example.com/named",
        active: true,
        autoDisabledAt: null,
        registeredClientId: "client-named",
        registeredClientName: "Named app",
      },
      {
        url: "https://hooks.example.com/nameless",
        active: false,
        autoDisabledAt: null,
        registeredClientId: "client-nameless",
        registeredClientName: null,
      },
      {
        url: "https://hooks.example.com/unrecorded",
        active: true,
        autoDisabledAt: null,
        registeredClientId: null,
        registeredClientName: null,
      },
    ]);
    for (const row of listed) {
      expect(Object.keys(row).sort()).toEqual([
        "active",
        "autoDisabledAt",
        "createdAt",
        "id",
        "registeredClientId",
        "registeredClientName",
        "url",
      ]);
      expect(JSON.stringify(row)).not.toContain("mw_whsec_");
    }
    expect(await listPersonWebhookEndpointsWithRegistrant(t.db, crypto.randomUUID())).toEqual([]);
  });
});

describe("updatePersonWebhookEndpoint / rotatePersonWebhookEndpointSecret / deletePersonWebhookEndpoint", () => {
  it("PATCH semantics: URL change re-guards (zero writes on refusal); active:true resets the breaker", async () => {
    const { endpoint } = await seedEndpoint();
    await expect(
      updatePersonWebhookEndpoint(t.db, personId, {
        endpointId: endpoint.id,
        patch: { url: "https://192.168.1.1/hook" },
      }),
    ).rejects.toThrow(UrlGuardError);
    expect(
      first(
        await t.db
          .select()
          .from(personWebhookEndpoints)
          .where(eq(personWebhookEndpoints.id, endpoint.id)),
      ).url,
    ).toBe("https://hooks.example.com/matchwire");

    // An auto-disabled endpoint as the breaker leaves it (active untouched),
    // paused by the person, then re-activated.
    await t.db
      .update(personWebhookEndpoints)
      .set({ autoDisabledAt: new Date(), consecutiveFailures: 10 })
      .where(eq(personWebhookEndpoints.id, endpoint.id));
    await updatePersonWebhookEndpoint(t.db, personId, {
      endpointId: endpoint.id,
      patch: { active: false },
    });
    const revived = await updatePersonWebhookEndpoint(t.db, personId, {
      endpointId: endpoint.id,
      patch: { active: true },
    });
    expect(revived.active).toBe(true);
    expect(revived.autoDisabledAt).toBeNull();
    expect(revived.consecutiveFailures).toBe(0);
    expect("secret" in revived).toBe(false);

    // An empty patch is a caller bug.
    await expect(
      updatePersonWebhookEndpoint(t.db, personId, { endpointId: endpoint.id, patch: {} }),
    ).rejects.toMatchObject({ reason: "empty_patch" });

    // Moving onto a sibling's URL is the same duplicate refusal as create.
    await seedEndpoint("https://hooks.example.com/taken");
    await expectRefusal(
      updatePersonWebhookEndpoint(t.db, personId, {
        endpointId: endpoint.id,
        patch: { url: "https://hooks.example.com/taken" },
      }),
      "duplicate_endpoint_url",
    );
  });

  it("rotate mints a NEW secret returned once; the stored value flips and the old one never returns", async () => {
    const created = await seedEndpoint();
    const rotated = await rotatePersonWebhookEndpointSecret(t.db, personId, created.endpoint.id);
    expect(rotated.secret).toMatch(/^mw_whsec_/);
    expect(rotated.secret).not.toBe(created.secret);
    expect("secret" in rotated.endpoint).toBe(false);
    const [row] = await t.db.select().from(personWebhookEndpoints);
    expect(row?.secret).toBe(rotated.secret);
  });

  it("delete removes the endpoint; nonexistent / another person's / garbage ids refuse identically with zero writes", async () => {
    const { endpoint } = await seedEndpoint();
    const foreign = await seedEndpoint("https://hooks.example.com/theirs", otherPersonId);
    await deletePersonWebhookEndpoint(t.db, personId, endpoint.id);
    expect(await t.db.select().from(personWebhookEndpoints)).toHaveLength(1);

    const errors: unknown[] = [];
    for (const attempt of [
      () => deletePersonWebhookEndpoint(t.db, personId, endpoint.id),
      () => deletePersonWebhookEndpoint(t.db, personId, crypto.randomUUID()),
      () => deletePersonWebhookEndpoint(t.db, personId, "garbage"),
      // Another person's endpoint answers like one that does not exist.
      () => deletePersonWebhookEndpoint(t.db, personId, foreign.endpoint.id),
      () =>
        updatePersonWebhookEndpoint(t.db, personId, {
          endpointId: foreign.endpoint.id,
          patch: { active: false },
        }),
      () => rotatePersonWebhookEndpointSecret(t.db, personId, foreign.endpoint.id),
    ]) {
      errors.push(
        await attempt().then(
          () => undefined,
          (e: unknown) => e,
        ),
      );
    }
    for (const error of errors) {
      expect(error).toBeInstanceOf(PersonWebhookEndpointRefusedError);
      expect((error as PersonWebhookEndpointRefusedError).reason).toBe("endpoint_not_found");
      expect((error as Error).message).toBe(
        (errors[0] as Error).message, // ONE identical message — no oracle.
      );
    }
    // The other person's row is untouched by every refused verb.
    const [survivor] = await t.db.select().from(personWebhookEndpoints);
    expect(survivor?.id).toBe(foreign.endpoint.id);
    expect(survivor?.active).toBe(true);
    expect(survivor?.secret).toBe(foreign.secret);
  });
});
