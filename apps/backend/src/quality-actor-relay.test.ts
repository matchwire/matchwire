import { once } from "node:events";
import { connect } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  actorCaptures,
  actorChecks,
  actorTransport,
  bindActorArguments,
} from "./testing/quality-actor-relay";
import {
  actionSchema,
  captureSupported,
  resolveAction,
  type Bindings,
} from "./testing/quality-record";

describe("actor logical bindings", () => {
  it("captures the observed slot parent and binds it without replacing identical prose", () => {
    const known: Bindings = new Map();
    const content = { slot: { slotId: "slot-id", candidacyId: "selection-id" } };
    const captures = actorCaptures("propose_conversation_interview_slot", content, known);
    expect(captures.map((capture) => capture.path)).toContainEqual(["slot", "candidacyId"]);
    for (const capture of captures) {
      const key = capture.path.at(-1) as keyof typeof content.slot;
      known.set(capture.ref.name, { kind: capture.ref.kind, value: content.slot[key] });
    }
    const bound = bindActorArguments({ candidacyId: "selection-id", body: "selection-id" }, known);
    expect(bound.args).toEqual({ candidacyId: null, body: "selection-id" });
    expect(() => bindActorArguments({ candidacyId: "other-world-id" }, known)).toThrow();
    const action = actionSchema.parse({
      actor: "S1" as const,
      tool: "confirm_interview_slot",
      ...bound,
      captures: [],
      checks: [],
      expect: "success" as const,
    });
    const fresh: Bindings = new Map(
      [...known].map(([name, ref]) => [name, { ...ref, value: `fresh-${ref.value}` }]),
    );
    expect(resolveAction(action, fresh)).toEqual({
      candidacyId: "fresh-selection-id",
      body: "selection-id",
    });
    expect(() =>
      resolveAction({ ...action, args: { candidacyId: "selection-id" }, bindings: [] }, fresh),
    ).toThrow("ID requires a logical binding");
  });
  it.each([
    ...[
      "propose_conversation_interview_slot",
      "propose_interview_slot",
      "confirm_interview_slot",
      "cancel_interview_slot",
      "respond_interview_slot",
      "cancel_confirmed_interview",
      "record_interview_intent",
      "record_interview_verdict",
    ].map((tool) => [tool, "slot"]),
    ["get_selection", "selection"],
    ["withdraw_from_selection", "selection"],
    ["get_pipeline_candidacy", "candidacy"],
    ["transition_candidacy", "candidacy"],
    ["convert_candidacy", "candidacy"],
  ])("captures only the actual parent output of %s", (tool, key) => {
    const captures = actorCaptures(
      tool!,
      { [key!]: { candidacyId: "id" }, candidacyId: "decoy" },
      new Map(),
    );
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({ path: [key, "candidacyId"], ref: { kind: "candidacy" } });
    expect(captureSupported(tool!, captures[0]!)).toBe(true);
    expect(captureSupported(tool!, { ...captures[0]!, path: ["candidacyId"] })).toBe(false);
    expect(captureSupported("unknown", captures[0]!)).toBe(false);
  });
  it.each([
    ["list_selections", "selections"],
    ["list_pipeline_candidacies", "candidacies"],
  ])("captures unique selection IDs from %s", (tool, key) => {
    const captures = actorCaptures(
      tool!,
      { [key!]: [{ candidacyId: "id" }, { candidacyId: "id" }] },
      new Map(),
    );
    expect(captures).toHaveLength(1);
    expect(captures[0]?.path).toEqual([key, 0, "candidacyId"]);
    expect(captureSupported(tool!, captures[0]!)).toBe(true);
    expect(captureSupported(tool!, { ...captures[0]!, path: [key!, "0", "candidacyId"] })).toBe(
      false,
    );
    const known: Bindings = new Map([["observed", { kind: "candidacy", value: "id" }]]);
    expect(actorCaptures(tool!, { [key!]: [{ candidacyId: "id" }] }, known)).toEqual([]);
  });
  const refs: Bindings = new Map([
    ["C1", { kind: "actor", value: "own-id" }],
    ["A", { kind: "job", value: "job-id" }],
  ]);
  it("binds semantic IDs including arrays but preserves identical free text and null", () => {
    const bound = bindActorArguments(
      { personId: "own-id", jobIds: ["job-id"], body: "own-id", cursor: null },
      refs,
    );
    expect(bound.args).toEqual({ personId: null, jobIds: [null], body: "own-id", cursor: null });
    expect(
      resolveAction(
        {
          actor: "C1",
          tool: "probe",
          ...bound,
          args: bound.args as { personId: null; jobIds: null[]; body: string; cursor: null },
          captures: [],
          checks: [],
          expect: "success",
        },
        refs,
      ),
    ).toEqual({ personId: "own-id", jobIds: ["job-id"], body: "own-id", cursor: null });
    expect(() => bindActorArguments({ personId: "unseen-id" }, refs)).toThrow(
      "unknown logical reference",
    );
  });
  it("captures only supported generated response paths and does not recapture known IDs", () => {
    const captures = actorCaptures(
      "list_conversations",
      { conversations: [{ threadId: "new-thread" }], body: "own-id" },
      refs,
    );
    expect(captures).toHaveLength(1);
    expect(captureSupported("list_conversations", captures[0]!)).toBe(true);
    expect(actorCaptures("create_job_posting", { jobId: "job-id" }, refs)).toEqual([]);
    expect(actorCaptures("unknown", { threadId: "new-thread" }, refs)).toEqual([]);
  });

  it("K2: learns a document from the registration and from each row of the shelf, and from no other shape", () => {
    const known = new Map(refs);
    const [registered] = actorCaptures("register_material", { material: { id: "doc-1" } }, known);
    expect(registered).toMatchObject({ path: ["material", "id"], ref: { kind: "material" } });
    known.set(registered!.ref.name, { kind: "material", value: "doc-1" });
    // The shelf lists the document already known and one more: only the new one is learned.
    const listed = actorCaptures(
      "list_materials",
      { materials: [{ id: "doc-1" }, { id: "doc-2" }] },
      known,
    );
    expect(listed.map((capture) => capture.path)).toEqual([["materials", 1, "id"]]);
    known.set(listed[0]!.ref.name, { kind: "material", value: "doc-2" });
    expect(captureSupported("register_material", registered!)).toBe(true);
    expect(captureSupported("list_materials", listed[0]!)).toBe(true);
    // Each shape belongs to its own tool, and a document is learned from no other response.
    const elsewhere: [string, Parameters<typeof captureSupported>[1]][] = [
      ["list_materials", registered!],
      ["register_material", listed[0]!],
      ["get_employer_thread", registered!],
      ["grant_material_share", registered!],
      ["list_materials", { ...listed[0]!, path: ["materials", "1", "id"] }],
      ["register_material", { ...registered!, ref: { name: "thread9", kind: "thread" } }],
    ];
    for (const [tool, capture] of elsewhere)
      expect([tool, capture.path, captureSupported(tool, capture)]).toEqual([
        tool,
        capture.path,
        false,
      ]);
    expect(
      actorCaptures(
        "get_employer_thread",
        { thread: { disclosedMaterials: [{ id: "doc-3" }] } },
        known,
      ),
    ).toEqual([]);
    // The learned document is what the next call names, with the conversation it is shared in.
    known.set("thread", { kind: "thread", value: "thread-id" });
    expect(
      bindActorArguments({ materialId: "doc-2", conversationId: "thread-id" }, known).bindings,
    ).toEqual([
      { path: ["materialId"], ref: listed[0]!.ref },
      { path: ["conversationId"], ref: { name: "thread", kind: "thread" } },
    ]);
    expect(() => bindActorArguments({ materialId: "doc-9" }, known)).toThrow(
      "unknown logical reference",
    );
  });

  it("checks a persisted interest only for express_interest or a single-job propose_jobs", () => {
    expect(actorChecks("express_interest", {})).toEqual(["interest-persisted"]);
    expect(actorChecks("propose_jobs", { jobIds: ["job-id"] })).toEqual(["interest-persisted"]);
    expect(actorChecks("propose_jobs", { jobIds: ["job-id", "other-job-id"] })).toEqual([]);
    expect(actorChecks("propose_jobs", { jobIds: "job-id" })).toEqual([]);
    expect(actorChecks("propose_jobs", {})).toEqual([]);
  });

  it("binds generated interview slots across proposal, display and confirmation without recapture", () => {
    const known = new Map(refs);
    for (const tool of ["propose_conversation_interview_slot", "confirm_interview_slot"]) {
      const captures = actorCaptures(tool, { slot: { slotId: "slot-id" } }, known);
      expect(captures).toHaveLength(1);
      expect(captureSupported(tool, captures[0]!)).toBe(true);
      expect(captureSupported(tool, { ...captures[0]!, path: ["slotId"] })).toBe(false);
      expect(
        captureSupported(tool, { ...captures[0]!, ref: { name: "slot1", kind: "thread" } }),
      ).toBe(false);
      expect(actorChecks(tool, {})).toEqual(["interview-facts"]);
    }
    const [capture] = actorCaptures(
      "get_employer_thread",
      { thread: { interviewSlots: [{ id: "slot-id" }] } },
      known,
    );
    expect(captureSupported("get_employer_thread", capture!)).toBe(true);
    expect(
      captureSupported("get_employer_thread", {
        ...capture!,
        path: ["thread", "interviewSlots", "0", "id"],
      }),
    ).toBe(false);
    known.set(capture!.ref.name, { kind: "slot", value: "slot-id" });
    expect(actorCaptures("confirm_interview_slot", { slot: { slotId: "slot-id" } }, known)).toEqual(
      [],
    );
    const bound = bindActorArguments({ slotId: "slot-id" }, known);
    expect(bound.bindings).toEqual([{ path: ["slotId"], ref: capture!.ref }]);
  });
});

describe("actor relay transport", () => {
  it("arms no keep-alive timer on the actor relay", async () => {
    const relay = await actorTransport(
      [{ id: "A", token: "controlled" }],
      async () => ({ tools: [] }),
      async () => ({ content: [] }),
    );
    try {
      // A 401 exercises the connection timer without a credential.
      const response = await fetch(relay.connections[0]!.endpoint, { method: "POST" });
      await response.text();
      expect(response.status).toBe(401);
      expect(response.headers.get("connection")).toBe("keep-alive");
      expect(response.headers.get("keep-alive")).toBeNull();
    } finally {
      await relay.close();
    }
  });

  /** Whether `work` settles within `ms`; the timer never outlives the race. */
  async function settlesWithin(work: Promise<unknown>, ms: number) {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  it("closes the actor relay without waiting on a connection that never carried a request", async () => {
    const relay = await actorTransport(
      [{ id: "A", token: "controlled" }],
      async () => ({ tools: [] }),
      async () => ({ content: [] }),
    );
    const endpoint = new URL(relay.connections[0]!.endpoint);
    const unused = connect(Number(endpoint.port), endpoint.hostname);
    try {
      await once(unused, "connect");
      const closedByServer = once(unused, "close");
      // A round trip on a second connection: the relay has accepted the first
      // by the time it answers, and holds one used keep-alive socket beside it.
      const response = await fetch(endpoint, { method: "POST" });
      await response.text();
      expect(response.status).toBe(401);
      // Unfixed, the wait is the socket's whole life; 3 s keeps a loaded machine green.
      expect(await settlesWithin(relay.close(), 3_000)).toBe(true);
      expect(await settlesWithin(closedByServer, 3_000)).toBe(true);
    } finally {
      unused.destroy();
      await relay.close();
    }
  });

  it("holds the actor relay's close for a call in flight and still delivers its result", async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = { content: [{ type: "text" as const, text: "held" }] };
    const relay = await actorTransport(
      [{ id: "A", token: "controlled" }],
      async () => ({ tools: [] }),
      async () => {
        entered();
        await gate;
        return held;
      },
    );
    const client = new Client({ name: "close-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(relay.connections[0]!.endpoint), {
          requestInit: { headers: { authorization: "Bearer controlled" } },
        }),
      );
      const result = client.callTool({ name: "anything", arguments: {} });
      await started;
      const closing = relay.close();
      expect(await settlesWithin(closing, 300)).toBe(false);
      release();
      // A relay that cut this connection leaves the call unanswered.
      expect(await settlesWithin(result, 5_000)).toBe(true);
      expect(await result).toMatchObject(held);
      await client.close();
      // The connection that carried the call idles until the client drops it
      // (about 4 s); this pins only that the close returns at all.
      expect(await settlesWithin(closing, 15_000)).toBe(true);
    } finally {
      release();
      await client.close();
      await relay.close();
    }
  });
});
