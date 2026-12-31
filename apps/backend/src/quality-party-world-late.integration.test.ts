import { afterEach, expect, it, vi } from "vitest";
import { CANDIDATE_VIEWER, hashOAuthToken, transitionCandidacy } from "@matchwire/db";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { SLOT_OFFSETS_MS, type ConnectionId } from "./testing/quality-fixture";
import { createPartyWorld, type PartyWorld, type SeedStep } from "./testing/quality-party-world";

const sha = "a".repeat(40);
const worlds: PartyWorld[] = [];
const open = async (options: Partial<Parameters<typeof createPartyWorld>[0]> = {}) => {
  const world = await createPartyWorld({ seed: 17, sourceSha: sha, executionSha: sha, ...options });
  worlds.push(world);
  return world;
};
afterEach(async () => {
  vi.restoreAllMocks();
  for (const world of worlds.splice(0)) await world.close();
});

const words = (text: string) => text.split(" ");
const PARTY_SCOPES = words(
  "intent:read intent:write posting:read posting:write conversation:read conversation:write thread:read thread:write pipeline:read pipeline:write",
).sort();
const LATE_SCOPES = [
  ...PARTY_SCOPES,
  ...words("disclosure:read disclosure:write application:read application:write"),
].sort();
const rows = async (world: PartyWorld, sql: string, values: unknown[] = []) =>
  (await world.owner.database.pool.query(sql, values)).rows;
/** The scopes the connection's own token row carries. */
const scopesOf = async (world: PartyWorld, id: ConnectionId) => {
  const token = world.owner.connection(id).authorization.replace("Bearer ", "");
  const table =
    id === "S1" || id === "S2"
      ? "staff_auth_oauth_access_tokens"
      : "candidate_auth_oauth_access_tokens";
  const [row] = await rows(world, `SELECT scopes FROM ${table} WHERE token=$1`, [
    hashOAuthToken(token),
  ]);
  return [...(row.scopes as string[])].sort();
};
const toolNames = async (world: PartyWorld, id: ConnectionId) =>
  (await world.listTools(id)).tools.map((tool) => tool.name).sort();
const setEmailOnMatch = (world: PartyWorld) =>
  world.call("C1", "set_disclosure_policy", {
    personId: world.owner.refs.get("C1"),
    subject: "email",
    policy: "on_match",
  });
const slots = (world: PartyWorld) =>
  rows(
    world,
    `SELECT id, candidacy_id, status, candidate_response, employer_verdict, candidate_verdict,
       starts_at, ends_at, COALESCE(ends_at, starts_at + interval '60 minutes') < now() AS done
     FROM interview_slots`,
  );
/** The pair's disclosure rows: the person's settings, the identity grant, the contact shares. */
const disclosures = async (world: PartyWorld) => ({
  policies: await rows(world, "SELECT subject, policy FROM disclosure_policy_records"),
  consents: await rows(world, "SELECT kind, level, grant_trigger FROM consent_records"),
  shares: await rows(
    world,
    "SELECT subject, grant_trigger, grantee_organization_id AS grantee FROM contact_share_records",
  ),
});
const NAME_OPENED_BY_MATCH = [{ kind: "granted", level: "full", grant_trigger: "mutual_interest" }];

it("starts disclosure-open with the candidate's own loosened setting already opened by the match", async () => {
  const [world, early] = await Promise.all([open({ variant: "disclosure-open" }), open()]);
  expect(world.metadata).toMatchObject({
    fixtureVersion: "party-world-2",
    variant: "disclosure-open",
  });
  const read = await world.call("C1", "get_disclosure_policies", {
    personId: world.owner.refs.get("C1"),
  });
  expect(read.isError).not.toBe(true);
  expect(read.structuredContent).toMatchObject({ policies: { email: "on_match" } });
  expect(await disclosures(world)).toEqual({
    policies: [{ subject: "email", policy: "on_match" }],
    consents: NAME_OPENED_BY_MATCH,
    shares: [
      { subject: "email", grant_trigger: "mutual_interest", grantee: world.owner.refs.get("E1") },
    ],
  });
  expect(await rows(world, "SELECT count(*)::int AS n FROM messages")).toEqual([{ n: 1 }]);
  expect(await slots(world)).toEqual([]);
  expect(world.owner.refs.has("slot")).toBe(false);

  // The later version widens the full candidate connections alone, and no tool list moves.
  for (const id of ["C1", "C2", "revocable"] as const)
    expect(await scopesOf(world, id)).toEqual(LATE_SCOPES);
  for (const id of ["S1", "S2"] as const) expect(await scopesOf(world, id)).toEqual(PARTY_SCOPES);
  expect(await scopesOf(world, "reader")).toEqual(["intent:read"]);
  expect(early.metadata.fixtureVersion).toBe("party-world-1");
  for (const id of ["C1", "S1"] as const)
    expect(await toolNames(world, id)).toEqual(await toolNames(early, id));
}, 60_000);

it.each(["chat"] as const)(
  "keeps %s on the first fixture version, its credentials and its scope refusal",
  async (variant) => {
    const world = await open({ variant });
    expect(world.metadata.fixtureVersion).toBe("party-world-1");
    expect(await scopesOf(world, "C1")).toEqual(PARTY_SCOPES);
    await expect(setEmailOnMatch(world)).rejects.toThrow(
      /"reason":"insufficient_scope","details":\{"requiredScope":"disclosure:write"\}/,
    );
    expect(await rows(world, "SELECT count(*)::int AS n FROM disclosure_policy_records")).toEqual([
      { n: 0 },
    ]);
  },
);

it.each(["slot-proposed", "post-interview"] as const)(
  "starts %s from one real slot whose times are the anchor plus the fixture's offsets",
  async (variant) => {
    const [world, twin] = await Promise.all([open({ variant }), open({ variant })]);
    expect(world.metadata).toMatchObject({ fixtureVersion: "party-world-2", variant });
    const [slot, ...others] = await slots(world);
    expect(others).toEqual([]);
    expect(world.owner.refs.get("slot")).toBe(slot.id);
    expect(world.owner.refs.get("candidacy")).toBe(slot.candidacy_id);
    expect(world.owner.refs.get("thread")).toBeTruthy();
    const candidacies = await rows(world, "SELECT id, state FROM candidacies");
    expect(candidacies).toEqual([{ id: slot.candidacy_id, state: "applied" }]);
    const state = [
      slot.status,
      slot.candidate_response,
      slot.employer_verdict,
      slot.candidate_verdict,
      slot.done,
    ];
    if (variant === "slot-proposed") {
      expect(state).toEqual(["proposed", null, null, null, false]);
    } else {
      // Confirmed, accepted, judged by the company, ended — and the candidate's intent still open.
      expect(state).toEqual(["confirmed", "accepted", "passed", null, true]);
    }
    // The proposal reaches the scheduling stage, which opens the email under the default setting.
    expect(await disclosures(world)).toEqual({
      policies: [],
      consents: NAME_OPENED_BY_MATCH,
      shares: [
        { subject: "email", grant_trigger: "scheduling", grantee: world.owner.refs.get("E1") },
      ],
    });
    // Two worlds of one state hold the same distance from their own anchors.
    const offsets = SLOT_OFFSETS_MS[variant];
    for (const each of [world, twin]) {
      const [row] = await slots(each);
      const anchor = Date.parse(each.metadata.clock.anchor);
      expect({
        startsAt: row.starts_at.getTime() - anchor,
        endsAt: row.ends_at.getTime() - anchor,
      }).toEqual(offsets);
    }
  },
  60_000,
);

const sentVerdicts = (sent: { mock: { calls: Parameters<typeof fetch>[] } }) =>
  sent.mock.calls.filter(
    ([, init]) =>
      typeof init?.body === "string" && init.body.includes('"record_interview_verdict"'),
  );
const cloneRows = async (observer: TestDb, name: string) =>
  (await observer.pool.query("SELECT datname FROM pg_database WHERE datname=$1", [name])).rows;

type Breaker = (db: TestDb, refs: ReadonlyMap<string, string>) => Promise<unknown>;
/** The candidate withdraws from the selection: no clock decides whether it is allowed. */
const candidateWithdraws: Breaker = async (db, refs) => {
  const [person] = (
    await db.pool.query("SELECT subject_token FROM persons WHERE id=$1", [refs.get("C1")])
  ).rows;
  return transitionCandidacy(db.db, CANDIDATE_VIEWER, {
    candidacyId: refs.get("candidacy")!,
    to: "withdrawn",
    actorToken: person.subject_token,
  });
};
/** The person's connections lose the permission to read and write their documents. */
const losesDocumentScopes: Breaker = (db) =>
  db.pool.query(
    "UPDATE candidate_auth_oauth_access_tokens SET scopes = array_remove(array_remove(scopes, 'material:write'), 'material:read')",
  );
const CHAT_STEPS = ["candidate-interest", "employer-proposal", "opening-message"] as const;
const SEED_STEPS = {
  "post-interview": [
    ...CHAT_STEPS,
    "slot-proposal",
    "slot-response",
    "slot-confirmation",
    "interview-verdict",
  ],
  "material-shared": [...CHAT_STEPS, "material-registration", "material-share"],
} as const satisfies Record<string, readonly SeedStep[]>;

// Every seeding move stops the world at the same line when it is refused, and a move is
// refused in one of two ways: the tool answers with a refusal, or the entrance answers 403
// before the tool runs and the call throws. One row walks each way.
it.each([
  {
    variant: "post-interview",
    step: "interview-verdict",
    refusal: "the tool's refusal",
    breaker: candidateWithdraws,
    cause: "quality seeded interview-verdict failed",
  },
  {
    variant: "material-shared",
    step: "material-registration",
    refusal: "the entrance's 403",
    breaker: losesDocumentScopes,
    cause: expect.stringContaining('"requiredScope":"material:write"'),
  },
] as const)(
  "fails $variant as a seed failure when $step meets $refusal, leaving no clone and no process",
  async ({ variant, step, breaker, cause }) => {
    const observer = await createTestDb();
    const sent = vi.spyOn(globalThis, "fetch");
    let name = "";
    let pid = 0;
    const seen: SeedStep[] = [];
    try {
      await expect(
        open({
          variant,
          beforeSeedStep: async (at, { db, refs, pid: backend }) => {
            seen.push(at);
            if (at !== step) return;
            name = new URL(db.url).pathname.slice(1);
            pid = backend ?? 0;
            await breaker(db, refs);
          },
        }),
      ).rejects.toMatchObject({
        message: "quality world initialization failed during seed",
        cause: { message: cause },
      });
      // The world stopped at the broken move: nothing after it was attempted.
      expect(seen).toEqual(SEED_STEPS[variant].slice(0, seen.length));
      expect(seen.at(-1)).toBe(step);
      // A refused verdict was sent once and never again.
      expect(sentVerdicts(sent)).toHaveLength(step === "interview-verdict" ? 1 : 0);
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(await cloneRows(observer, name)).toHaveLength(0);
    } finally {
      await observer.drop();
    }
  },
);

it("stops a post-interview world whose wait for the interview's end is interrupted", async () => {
  const observer = await createTestDb();
  const sent = vi.spyOn(globalThis, "fetch");
  const abort = new AbortController();
  let name = "";
  let pid = 0;
  try {
    await expect(
      open({
        variant: "post-interview",
        signal: abort.signal,
        beforeSeedStep: async (at, { db, pid: backend }) => {
          if (at !== "interview-verdict") return;
          name = new URL(db.url).pathname.slice(1);
          pid = backend ?? 0;
        },
        onVerdictWait: () => abort.abort(),
      }),
    ).rejects.toMatchObject({
      message: "quality world initialization failed during seed",
      cause: { message: "quality initialization interrupted" },
    });
    expect(sentVerdicts(sent)).toHaveLength(0);
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await cloneRows(observer, name)).toHaveLength(0);
  } finally {
    await observer.drop();
  }
});
