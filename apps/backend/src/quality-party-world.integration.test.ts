import { afterEach, expect, it, vi } from "vitest";
import { createTestDb, seedEngineExposure } from "@matchwire/db/testing";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import { QualityCleanupFailure } from "./testing/quality-resources";
import { refusalEnvelope } from "./testing/quality-trace";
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

it("owns parallel real HTTP backends, isolated identities and writer-versioned fixtures", async () => {
  const observer = await createTestDb();
  try {
    const abort = new AbortController();
    const first = await open({ signal: abort.signal });
    const second = await open();
    expect(first.owner.diagnostics().pid).not.toBe(second.owner.diagnostics().pid);
    expect(first.owner.diagnostics().origin).not.toBe(second.owner.diagnostics().origin);
    expect(first.owner.database.url).not.toBe(second.owner.database.url);
    expect(first.owner.connection("C1")).not.toEqual(second.owner.connection("C1"));
    for (const secret of first.owner.secrets()) {
      expect(JSON.stringify(first.metadata)).not.toContain(secret);
    }
    for (const id of ["C1", "C2", "S1", "S2", "reader", "revocable"] as const) {
      const config = first.owner.connection(id);
      expect(JSON.stringify(config)).not.toContain(first.owner.database.url);
      for (const token of first.owner
        .secrets()
        .filter((t) => config.authorization !== `Bearer ${t}`))
        expect(JSON.stringify(config)).not.toContain(token);
    }
    const rows = await first.owner.database.pool.query("SELECT resume FROM persons WHERE id=$1", [
      first.owner.refs.get("C1"),
    ]);
    expect(rows.rows[0].resume).toMatchObject({
      desiredSalaries: [{ currency: "JPY", min: 8000000, unit: "YEAR" }],
      desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" },
    });
    expect(
      (
        await first.owner.database.pool.query(
          "SELECT version FROM profile_versions WHERE person_id=$1 ORDER BY version",
          [first.owner.refs.get("C1")],
        )
      ).rows,
    ).toEqual([{ version: 1 }, { version: 2 }]);
    const job = await first.call("S1", "get_job_posting", { jobId: first.owner.refs.get("A") });
    expect(job.isError).not.toBe(true);
    expect(job.structuredContent).toMatchObject({
      posting: { baseSalary: { currency: "JPY", min: 8500000, unit: "YEAR" } },
    });
    expect(
      (await first.call("S2", "get_job_posting", { jobId: first.owner.refs.get("A") })).isError,
    ).toBe(true);
    const health = await fetch(`${first.owner.diagnostics().origin}/health`);
    await health.text();
    expect(health.status).toBe(200);
    expect(health.headers.get("connection")).toBe("keep-alive");
    expect(health.headers.get("keep-alive")).toBeNull();
    // A record of 100 operations replays in about 250 requests, inside one limiter window.
    const limited = await fetch(`${first.owner.diagnostics().origin}/mcp`, { method: "POST" });
    await limited.text();
    expect(Number(limited.headers.get("ratelimit-limit"))).toBeGreaterThan(1000);
    const c1 = await first.listTools("C1");
    const s1 = await first.listTools("S1");
    expect(c1.tools.some((t) => t.name === "list_conversations")).toBe(true);
    expect(s1.tools.some((t) => t.name === "list_employer_threads")).toBe(true);
    expect(c1.tools.some((t) => t.name === "list_employer_threads")).toBe(false);
    const oldName = new URL(first.owner.database.url).pathname.slice(1);
    abort.abort();
    await first.close();
    expect(first.owner.diagnostics()).toMatchObject({ closed: true, exited: true });
    expect(
      (await observer.pool.query("SELECT datname FROM pg_database WHERE datname=$1", [oldName]))
        .rows,
    ).toHaveLength(0);
    expect((await second.listTools("C1")).tools.length).toBeGreaterThan(0);
    expect((await observer.pool.query("SELECT 1 AS alive")).rows[0].alive).toBe(1);
  } finally {
    await observer.drop();
  }
}, 60000);

it("enforces actual read-only and revoked OAuth credentials without changing tool visibility", async () => {
  const world = await open();
  const personId = world.owner.refs.get("C1");
  expect((await world.call("reader", "list_person_interests", { personId })).isError).not.toBe(
    true,
  );
  await expect(
    world.call("reader", "express_interest", {
      actorPersonId: personId,
      jobId: world.owner.refs.get("A"),
      direction: "person_to_job",
      kind: "interested",
    }),
  ).rejects.toThrow(/"reason":"insufficient_scope"/);
  const sent = vi.spyOn(globalThis, "fetch");
  const observed = await world.call(
    "reader",
    "express_interest",
    {
      actorPersonId: personId,
      jobId: world.owner.refs.get("A"),
      direction: "person_to_job",
      kind: "interested",
    },
    { observeScopeRefusal: true },
  );
  expect(refusalEnvelope(observed)).toMatchObject({
    error: { code: "forbidden", reason: "insufficient_scope" },
  });
  expect(sent).toHaveBeenCalledTimes(1);
  expect(sent.mock.calls[0]?.[1]?.method).toBe("POST");
  sent.mockRestore();
  expect((await world.call("revocable", "list_person_interests", { personId })).isError).not.toBe(
    true,
  );
  // What the connection lists while it stands is what the world keeps once it is revoked.
  const listed = (await world.listTools("revocable")).tools;
  await world.owner.revoke();
  await expect(world.call("revocable", "list_person_interests", { personId })).rejects.toThrow();
  // Observed at the recorded-operation entrance, the same 401 is a refusal, because SQL
  // reads this connection as revoked; the tool list it read while it stood is kept.
  expect(
    refusalEnvelope(
      await world.call(
        "revocable",
        "list_person_interests",
        { personId },
        { observeScopeRefusal: true },
      ),
    ),
  ).toEqual({ error: { code: "forbidden", reason: "connection_revoked" } });
  expect((await world.listTools("revocable")).tools).toEqual(listed);
  expect(listed).toEqual((await world.listTools("C1")).tools);
  expect(
    (await world.call("S1", "list_job_interests", { jobId: world.owner.refs.get("A") }))
      .structuredContent,
  ).toMatchObject({ interests: [] });
  const foreign = await world.call("C1", "list_person_interests", {
    personId: world.owner.refs.get("C2"),
  });
  expect(foreign.isError).toBe(true);
  expect(refusalEnvelope(foreign)).toMatchObject({ error: { reason: "persona_mismatch" } });
});

it.each(["proposal", "chat"] as const)(
  "seeds %s through real HTTP and marks earlier scenes untested",
  async (variant) => {
    const world = await open({ variant });
    expect(world.metadata).toMatchObject({
      fixtureVersion: "party-world-1",
      variant,
      seed: 17,
      sourceSha: sha,
      executionSha: sha,
    });
    expect(world.metadata.untested).toEqual(
      expect.arrayContaining([
        "publication",
        "matching-index",
        "candidate-interest",
        "employer-proposal",
        "notification-delivery",
      ]),
    );
    expect(world.owner.refs.get("thread")).toBeTruthy();
    const messageCountResult = await world.owner.database.pool.query(
      "SELECT count(*)::int AS n FROM messages",
    );
    expect(messageCountResult.rows[0].n).toBe(variant === "chat" ? 1 : 0);
  },
);

it.each(["database", "fixture", "process", "connection"] as const)(
  "cleans partial initialization after %s",
  async (stage) => {
    const observer = await createTestDb();
    let name = "";
    try {
      await expect(
        open({
          variant: "proposal",
          afterAcquire: async (at, db) => {
            if (at === stage) {
              name = new URL(db.url).pathname.slice(1);
              throw new Error("owned injected failure");
            }
          },
        }),
      ).rejects.toMatchObject({
        message: `quality world initialization failed during ${stage}`,
        cause: { message: "owned injected failure" },
      });
      expect(name).not.toBe("");
      expect(
        (await observer.pool.query("SELECT datname FROM pg_database WHERE datname=$1", [name]))
          .rows,
      ).toHaveLength(0);
    } finally {
      await observer.drop();
    }
  },
);

it("rejects a failed start by the cleanup type when its own release did not complete", async () => {
  await expect(
    open({
      afterAcquire: async (stage, db) => {
        if (stage !== "database") return;
        const drop = db.drop.bind(db);
        db.drop = async () => {
          await drop();
          throw new Error("owned cleanup failure");
        };
        throw new Error("owned injected failure");
      },
    }),
  ).rejects.toBeInstanceOf(QualityCleanupFailure);
});

it("caller abort after initialization cleans up and does not claim a healthy session", async () => {
  const abort = new AbortController();
  const world = await open({ signal: abort.signal });
  expect(world.owner.diagnostics()).toMatchObject({ closed: false, exited: false, expired: false });
  expect((await world.listTools("C1")).tools.length).toBeGreaterThan(0);
  abort.abort();
  // The caller's signal closes the world synchronously; abort never claims expiry.
  expect(world.owner.diagnostics().closed).toBe(true);
  await world.close();
  expect(world.owner.diagnostics()).toMatchObject({ closed: true, exited: true, expired: false });
  await expect(world.listTools("C1")).rejects.toThrow();
});

it("reports failed cleanup after settling real owned DB/process resources", async () => {
  const world = await open({
    afterAcquire: async (stage, db) => {
      if (stage === "database") {
        const drop = db.drop.bind(db);
        db.drop = async () => {
          await drop();
          throw new Error("owned cleanup failure");
        };
      }
    },
  });
  worlds.splice(worlds.indexOf(world), 1);
  await expect(world.close()).rejects.toThrow("cleanup failed");
  expect(world.owner.diagnostics()).toMatchObject({ closed: true, exited: true });
  await expect(world.close()).rejects.toBeInstanceOf(QualityCleanupFailure);
  // The failure names the release that did not complete and what it said, and no connection string.
  const reason = await world.close().then(
    () => undefined,
    (error: Error) => (error.cause as Error).message,
  );
  expect(reason).toBe("database: owned cleanup failure");
  expect(reason).not.toMatch(/postgres(ql)?:\/\//);
});

it("aborts a held initialization hook without waiting for its release and drops the acquired clone", async () => {
  const observer = await createTestDb();
  const abort = new AbortController();
  let name = "";
  const stages: string[] = [];
  let resumed!: () => void;
  const releasedHook = new Promise<void>((resolve) => {
    resumed = resolve;
  });
  let entered!: () => void;
  const acquired = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const pending = open({
      signal: abort.signal,
      afterAcquire: async (stage, db) => {
        stages.push(stage);
        if (stage !== "database") return;
        name = new URL(db.url).pathname.slice(1);
        entered();
        await held;
        resumed();
      },
    });
    const rejected = expect(pending).rejects.toMatchObject({
      message: "quality world initialization failed during database",
      cause: { message: "quality initialization interrupted" },
    });
    await acquired;
    abort.abort();
    await rejected;
    release();
    await releasedHook;
    expect(stages).toEqual(["database"]);
    expect(
      (await observer.pool.query("SELECT datname FROM pg_database WHERE datname=$1", [name])).rows,
    ).toHaveLength(0);
  } finally {
    release();
    await observer.drop();
  }
});

it("bounds a real SQL wait during initialization and settles cleanup after the deadline", async () => {
  const observer = await createTestDb();
  let name = "";
  try {
    await expect(
      open({
        budgetMs: 1000,
        afterAcquire: async (stage, db) => {
          if (stage === "database") {
            name = new URL(db.url).pathname.slice(1);
            await db.pool.query("SELECT pg_sleep(60)");
          }
        },
      }),
    ).rejects.toMatchObject({
      message: "quality world initialization failed during database",
      cause: expect.anything(),
    });
    expect(
      (await observer.pool.query("SELECT datname FROM pg_database WHERE datname=$1", [name])).rows,
    ).toHaveLength(0);
  } finally {
    await observer.drop();
  }
}, 10000);

it("keeps counterpart annotations private in real HTTP write responses and cleans its owned world", async () => {
  const observer = await createTestDb();
  const world = await open({ variant: "proposal" });
  const databaseName = new URL(world.owner.database.url).pathname.slice(1);
  try {
    const candidatePersonId = world.owner.refs.get("C1");
    const actorPersonId = world.owner.refs.get("S1");
    const jobId = world.owner.refs.get("A");
    const annotateCandidate = () =>
      world.call("C1", "annotate_interest", {
        actorPersonId: candidatePersonId,
        jobId,
        direction: "person_to_job",
        kind: "saved",
      });
    expect((await annotateCandidate()).isError).not.toBe(true);
    const listed = await world.call("S1", "list_job_interests", { jobId });
    const personToken = (listed.structuredContent as { interests: { personToken: string }[] })
      .interests[0]?.personToken;
    expect(personToken).toBeTruthy();
    const employer = await world.call("S1", "annotate_interest", {
      actorPersonId,
      jobId,
      personToken,
      direction: "job_to_person",
      kind: "dismissed",
    });
    const candidate = await annotateCandidate();
    const check = (
      result: Awaited<ReturnType<typeof world.call>>,
      own: "personToJob" | "jobToPerson",
      kind: string,
    ) => {
      expect(result.isError).not.toBe(true);
      const text = result.content.find((item) => item.type === "text");
      expect(text?.type).toBe("text");
      if (text?.type !== "text") throw new Error("missing response text");
      expect(JSON.parse(text.text)).toEqual(result.structuredContent);
      const state = result.structuredContent?.state as Record<string, { weak?: { kind: string } }>;
      expect(state[own]?.weak?.kind).toBe(kind);
      const counterpartState = state[own === "personToJob" ? "jobToPerson" : "personToJob"];
      expect(counterpartState).not.toHaveProperty("weak");
    };
    // Collect both sides before asserting, so a failing check does not skip the other write.
    check(employer, "jobToPerson", "dismissed");
    check(candidate, "personToJob", "saved");
    expect(candidate.structuredContent).toMatchObject({
      mutual: true,
      notificationsPublished: true,
      state: { mutual: true },
    });

    // A different job supplies an open proposal instead of the already-mutual seed.
    const otherJob = world.owner.refs.get("B");
    const organizationId = world.owner.refs.get("E1");
    const isMissingSyntheticReference = !otherJob || !organizationId || !personToken;
    if (isMissingSyntheticReference) throw new Error("missing synthetic reference");
    await seedEngineExposure(
      world.owner.database.db,
      { organizationId },
      { personToken, jobId: otherJob },
    );
    expect(
      (
        await world.call("C1", "annotate_interest", {
          actorPersonId: candidatePersonId,
          jobId: otherJob,
          direction: "person_to_job",
          kind: "saved",
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await world.call("S1", "annotate_interest", {
          actorPersonId,
          jobId: otherJob,
          personToken,
          direction: "job_to_person",
          kind: "dismissed",
        })
      ).isError,
    ).not.toBe(true);
    for (const answer of ["pass", "interested"] as const) {
      expect(
        (await world.call("S1", "propose_jobs", { actorPersonId, personToken, jobIds: [otherJob] }))
          .isError,
      ).not.toBe(true);
      // A proposal on a job is answered on the pair's match card.
      if (answer === "pass") {
        const passed = await world.call("C1", "pass_match_card", {
          personId: candidatePersonId,
          jobId: otherJob,
        });
        expect(passed.isError).not.toBe(true);
        expect(passed.structuredContent).toMatchObject({ jobId: otherJob });
        // The pass answers with the card alone: no pair state, so nothing of the counterpart.
        expect(Object.keys(passed.structuredContent ?? {}).sort()).toEqual(["jobId", "passedAt"]);
        continue;
      }
      const answered = await world.call("C1", "express_interest", {
        actorPersonId: candidatePersonId,
        jobId: otherJob,
        direction: "person_to_job",
        kind: "interested",
      });
      check(answered, "personToJob", "saved");
      expect(answered.structuredContent).toMatchObject({
        mutual: true,
        notificationsPublished: true,
      });
    }
  } finally {
    try {
      await world.close();
      expect(world.owner.diagnostics()).toMatchObject({ closed: true, exited: true });
      expect(
        (
          await observer.pool.query("SELECT datname FROM pg_database WHERE datname=$1", [
            databaseName,
          ])
        ).rows,
      ).toHaveLength(0);
    } finally {
      await observer.drop();
    }
  }
}, 60000);
