import { notificationDeliveries } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ChatPlan,
  CONFIDENTIAL_JOB_TITLE,
  type ConfidentialJobWorld,
  connectTools,
  publishablePosting,
  type SeededChat,
  seedChat,
  seedConfidentialJobWorld,
  staffToolContext,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import {
  AGREED_TERMS_BLIND_ROWS,
  type WalkRefs,
  type WalkScene,
} from "./testing/staff-entrance-classification";
import {
  ABSENT,
  ABSENT_REFS,
  type Call,
  comparable,
  everyPage,
  population,
  rowsOf,
  tableDigestsOf,
  toolNamed,
  UNSEEING_CALLERS,
  walkedInputs,
} from "./testing/staff-entrance-walk";

/**
 * The staff-side confidentiality walk (ADR-0149) over the chats a pair's
 * history can leave behind — the population and the comparison are
 * `staff-entrance-walk.integration.test.ts`'s:
 *
 * - terms agreed in a confidential job's chat: the chat, the terms, their
 *   seat and its slot answer a staff caller who cannot see the job exactly as
 *   references nothing hold, nothing is written, no read over the
 *   organization names them — and the job's assignee is answered differently;
 * - terms agreed in a chat the whole staff reads, on a job or on none, are
 *   answered to a member differently from references nothing holds;
 * - after such a chat's topic turned to another job, every tool that takes
 *   the terms, their seat or its slot answers a caller as the keyed read of
 *   the seat's selection record answers that caller, and the seat exists for
 *   exactly the callers whose page of the chat holds the terms: terms agreed
 *   on the confidential job stay its assignee's alone, and terms agreed where
 *   everyone reads stay everyone's. A slot proposed from the conversation is
 *   a line of the chat, so it is also held to who may act on the chat as it
 *   stands, or be on the seat's staff;
 * - a chat is read period by period of its topic: a staff caller reads the
 *   lines of the periods whose job they can see and nothing of the others,
 *   the job's assignee reads every line, and a chat whose topic is now a job
 *   the caller cannot see takes no write from them;
 * - the delivery log follows the same periods: of a pair whose chat turned,
 *   a staff caller is served the rows of the job they can see and none of
 *   the other's, whatever the credential's scopes.
 */

const PLANS = {
  agreedOnConfidential: { opensOn: "confidential", agrees: true },
  agreedOnOrdinary: { opensOn: "ordinary", agrees: true },
  agreedWithoutJob: { opensOn: "terms" },
  agreedThenTurnedToOrdinary: { opensOn: "confidential", agrees: true, turnsTo: "ordinary" },
  agreedThenTurnedToConfidential: { opensOn: "ordinary", agrees: true, turnsTo: "confidential" },
  turnedToConfidential: { opensOn: "ordinary", turnsTo: "confidential" },
  turnedFromConfidential: { opensOn: "confidential", turnsTo: "ordinary" },
} satisfies Record<string, ChatPlan>;

/** The reads that return a chat's lines. */
const CHAT_READS = ["list_employer_threads", "get_employer_thread"] as const;

/** A chat's own references: the chat, and the terms, seat and slot it holds. */
const refsOf = (chat: SeededChat, { thread = true } = {}): WalkRefs => ({
  ...ABSENT_REFS,
  ...(thread && { threadId: chat.threadId }),
  ...chat.agreed,
});

/** The reference rows with an input that names one of `keys`. */
function rowsNaming(...keys: (keyof WalkRefs)[]) {
  const probe = "00000000-0000-4000-8000-00000000beef";
  const person = { personId: ABSENT, personToken: ABSENT };
  const scene: WalkScene = {
    refs: { ...ABSENT_REFS, ...Object.fromEntries(keys.map((key) => [key, probe])) },
    requestId: ABSENT,
    actorPersonId: ABSENT,
    candidate: person,
    suitor: person,
    revisedPosting: publishablePosting("probe"),
    evaluatorPersonId: ABSENT,
    absentId: ABSENT,
  };
  return rowsOf("reference").filter(([, entrance]) => walkedInputs(entrance, scene).length > 0);
}

const chatRows = rowsNaming("threadId", "agreementId", "candidacyId", "slotId");
const seatRows = rowsNaming("agreementId", "candidacyId", "slotId");
const currentTopicRows = rowsNaming("threadId").filter(
  ([name]) => toolNamed.get(name)?.kind === "write" || name === "list_proposal_options",
);
const notBlind = ([name]: readonly [string, unknown]) => !(name in AGREED_TERMS_BLIND_ROWS);
/** The keyed read of a seat's selection record: what the other seat rows are held to. */
const SEAT_READ = "get_pipeline_candidacy";
/** The seat row that adds a line to the chat: held to the chat's writers too. */
const SEAT_CHAT_WRITE = "propose_conversation_interview_slot";

let t: TestDb;
let world: ConfidentialJobWorld;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

async function reseed(): Promise<void> {
  await truncateAll(t.db);
  world = await seedConfidentialJobWorld(t.db);
}

const sceneOf = (chat: SeededChat, refs: WalkRefs, actorPersonId: string): WalkScene => ({
  refs,
  requestId: ABSENT,
  actorPersonId,
  candidate: chat.person,
  suitor: world.suitor,
  revisedPosting: publishablePosting("Revised Platform Lead"),
  evaluatorPersonId: world.evaluator.personId,
  absentId: ABSENT,
});

const tableDigests = () => tableDigestsOf(t.db);

const DELIVERY_LOG = "list_notification_deliveries";

/** The delivery rows of the pair behind `chat`, split by whether the confidential job is the row's job or the seat it names. */
async function deliveriesOf(chat: SeededChat) {
  const rows = await t.db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.organizationId, world.organizationId));
  const ofPair = rows.filter(
    (row) =>
      row.recipientToken === chat.person.personToken ||
      [chat.threadId, chat.person.personToken].includes(row.subjectRef),
  );
  const ids = (kept: boolean) =>
    ofPair
      .filter((row) => [row.jobId, row.seatJobId].includes(world.confidential.jobId) === kept)
      .map((row) => row.id)
      .sort();
  return { onConfidentialJob: ids(true), onOtherJobs: ids(false) };
}

/** Of `ids`, the ones the caller's whole delivery log names. */
async function servedOf(call: Call, ids: string[]): Promise<string[]> {
  const text = textOf(await everyPage(call, DELIVERY_LOG, {}));
  return ids.filter((id) => text.includes(id));
}
const textOf = (answer: ToolCallResult | ToolCallResult[]) => JSON.stringify(answer);
const confidentialJob = () => [world.confidential.jobId, CONFIDENTIAL_JOB_TITLE];

/** Of `markers`, the ones an answer names, except the ones the caller's own input named. */
function named(
  markers: string[],
  answer: ToolCallResult | ToolCallResult[],
  input: Record<string, unknown>,
): string[] {
  const passed = JSON.stringify(input);
  const text = textOf(answer);
  return markers.filter((marker) => !passed.includes(marker) && text.includes(marker));
}

describe("the rows these walks call", () => {
  it("are pinned by name", () => {
    expect(chatRows.map(([name]) => name).sort()).toEqual([
      "cancel_interview_slot",
      "confirm_interview_slot",
      "convert_candidacy",
      "get_employer_thread",
      "get_pipeline_candidacy",
      "list_proposal_options",
      "propose_conversation_interview_slot",
      "propose_interview_slot",
      "propose_jobs",
      "record_agreement",
      "record_interview_verdict",
      "reply_to_candidate",
      "request_material",
      "save_thread_workstate",
      "transition_candidacy",
    ]);
    expect(seatRows.map(([name]) => name).sort()).toEqual([
      "cancel_interview_slot",
      "confirm_interview_slot",
      "convert_candidacy",
      SEAT_READ,
      "propose_conversation_interview_slot",
      "propose_interview_slot",
      "record_interview_verdict",
      "request_material",
      "transition_candidacy",
    ]);
    expect(currentTopicRows.map(([name]) => name).sort()).toEqual([
      "list_proposal_options",
      "propose_jobs",
      "record_agreement",
      "reply_to_candidate",
      "request_material",
      "save_thread_workstate",
    ]);
    for (const name of CHAT_READS) expect(toolNamed.get(name)?.kind, name).toBe("read");
  });
});

describe.each(UNSEEING_CALLERS)("%s", (_label, seat, actor) => {
  let call: Call;
  let close: () => Promise<void>;
  let chats: Record<
    "agreedOnConfidential" | "turnedToConfidential" | "turnedFromConfidential",
    SeededChat
  >;

  beforeAll(async () => {
    await reseed();
    chats = {
      agreedOnConfidential: await seedChat(t.db, world, PLANS.agreedOnConfidential),
      turnedToConfidential: await seedChat(t.db, world, PLANS.turnedToConfidential),
      turnedFromConfidential: await seedChat(t.db, world, PLANS.turnedFromConfidential),
    };
    ({ call, close } = await connectTools(population, staffToolContext(t.db, world, seat(world))));
  });
  afterAll(async () => {
    await close();
  });

  /** Every input of `row` that names the chat's references answers as one naming ids nothing holds, and writes nothing. */
  async function expectAbsent(
    [name, entrance]: (typeof chatRows)[number],
    chat: SeededChat,
    markers: string[],
  ): Promise<void> {
    const refs = refsOf(chat);
    // A service key must still see no chat when it acts for the job's assignee.
    const staff =
      seat(world) === null && (name === "list_proposal_options" || name === "propose_jobs")
        ? world.assignee
        : actor(world);
    const walked = walkedInputs(entrance, sceneOf(chat, refs, staff.personId));
    expect(walked.length, name).toBeGreaterThan(0);
    for (const { input, absent } of walked) {
      const before = await tableDigests();
      const missing = await call(name, absent);
      const answer = await call(name, input);
      expect(await tableDigests(), `${name} wrote`).toEqual(before);
      expect(comparable(name, answer, refs), name).toBe(comparable(name, missing, ABSENT_REFS));
      expect(named(markers, answer, input), name).toEqual([]);
    }
  }

  describe("terms agreed in the confidential job's chat", () => {
    const markers = () => {
      const chat = chats.agreedOnConfidential;
      return [...Object.values(refsOf(chat)), chat.lines.opened, ...confidentialJob()].filter(
        (marker) => marker !== ABSENT,
      );
    };

    it.each(chatRows)(
      "%s answers the chat, the terms, their seat and its slot as it answers references nothing holds, and writes nothing",
      async (...row) => {
        await expectAbsent(row, chats.agreedOnConfidential, markers());
      },
    );

    it.each(rowsOf("set_read"))(
      "%s names none of them, and writes nothing",
      async (name, entrance) => {
        const chat = chats.agreedOnConfidential;
        const input = entrance.input(sceneOf(chat, refsOf(chat), actor(world).personId));
        const before = await tableDigests();
        const answer = await everyPage(call, name, input);
        expect(await tableDigests(), `${name} wrote`).toEqual(before);
        expect(named(markers(), answer, input), name).toEqual([]);
      },
    );
  });

  describe("a chat whose topic turned to the confidential job", () => {
    it.each(CHAT_READS)(
      "%s returns the lines of the earlier topic and nothing of the confidential job's period",
      async (name) => {
        const chat = chats.turnedToConfidential;
        const text = textOf(await everyPage(call, name, { threadId: chat.threadId }));
        expect(text).toContain(chat.lines.opened);
        for (const hidden of [chat.lines.turned ?? ABSENT, ...confidentialJob()]) {
          expect(text, name).not.toContain(hidden);
        }
      },
    );

    it.each(currentTopicRows)(
      "%s answers the chat as it answers a chat nothing holds, and writes nothing",
      async (...row) => {
        const chat = chats.turnedToConfidential;
        await expectAbsent(row, chat, [chat.lines.turned ?? ABSENT, ...confidentialJob()]);
      },
    );
  });

  describe.each(["turnedToConfidential", "turnedFromConfidential"] as const)(
    "the delivery log, of the pair whose chat is %s",
    (plan) => {
      it("serves the rows of the job everyone sees and none of the confidential job's", async () => {
        const { onConfidentialJob, onOtherJobs } = await deliveriesOf(chats[plan]);
        expect(onConfidentialJob.length).toBeGreaterThan(0);
        expect(onOtherJobs.length).toBeGreaterThan(0);
        expect(await servedOf(call, onConfidentialJob)).toEqual([]);
        expect(await servedOf(call, onOtherJobs)).toEqual(onOtherJobs);
      });
    },
  );

  describe("a chat whose topic turned from the confidential job to a job everyone sees", () => {
    it.each(CHAT_READS)(
      "%s returns the lines of the later topic and nothing of the confidential job's period",
      async (name) => {
        const chat = chats.turnedFromConfidential;
        const text = textOf(await everyPage(call, name, { threadId: chat.threadId }));
        expect(text).toContain(chat.lines.turned);
        for (const hidden of [chat.lines.opened, ...confidentialJob()]) {
          expect(text, name).not.toContain(hidden);
        }
      },
    );
  });
});

describe("a service key bound to nobody that may only read notifications", () => {
  let call: Call;
  let close: () => Promise<void>;
  let chat: SeededChat;

  beforeAll(async () => {
    await reseed();
    chat = await seedChat(t.db, world, PLANS.agreedOnConfidential);
    // A second pair on the job everyone reads: its rows are this key's to read.
    await seedChat(t.db, world, PLANS.agreedOnOrdinary);
    const ctx = staffToolContext(t.db, world, null);
    ({ call, close } = await connectTools(population, {
      ...ctx,
      credential: { ...ctx.credential, scopes: ["notification:read"] },
    }));
  });
  afterAll(async () => {
    await close();
  });

  it("is served a delivery log that names none of the confidential job's records, nor the terms agreed in its chat", async () => {
    const pages = await everyPage(call, DELIVERY_LOG, {});
    expect(pages[0]?.isError ?? false).toBe(false);
    const markers = [...Object.values(refsOf(chat)), ...Object.values(world.confidential)].filter(
      (marker) => marker !== ABSENT,
    );
    expect(named(markers, pages, {})).toEqual([]);
    // The log is not empty for this key: the organization's other rows are its to read.
    expect(
      pages.flatMap((page) => page.structuredContent?.deliveries ?? []).length,
    ).toBeGreaterThan(0);
  });
});

/** A world that is seeded again only after a write landed in it. */
function freshWorld(seed: () => Promise<void>) {
  const state = { stale: true };
  beforeEach(async () => {
    if (!state.stale) return;
    await reseed();
    await seed();
    state.stale = false;
  });
  return {
    /** Run `run` as `seat`; the world is stale afterwards when a row changed. */
    async as<T>(seat: ConfidentialJobWorld["assignee"] | null, run: (call: Call) => Promise<T>) {
      const before = await tableDigests();
      const { call, close } = await connectTools(population, staffToolContext(t.db, world, seat));
      try {
        return await run(call);
      } finally {
        await close();
        state.stale = JSON.stringify(await tableDigests()) !== JSON.stringify(before);
      }
    },
  };
}

/** Every input of `row` that names the chat's references is answered differently from one naming ids nothing holds. */
async function expectPresent(
  call: Call,
  [name, entrance]: (typeof chatRows)[number],
  chat: SeededChat,
  actorPersonId: string,
): Promise<void> {
  const refs = refsOf(chat);
  const walked = walkedInputs(entrance, sceneOf(chat, refs, actorPersonId));
  expect(walked.length, name).toBeGreaterThan(0);
  for (const { input, absent } of walked) {
    const missing = await call(name, absent);
    const answer = await call(name, input);
    expect(comparable(name, answer, refs), name).not.toBe(comparable(name, missing, ABSENT_REFS));
  }
}

describe("the job's assignee, on terms agreed in the confidential job's chat", () => {
  let chat: SeededChat;
  const fresh = freshWorld(async () => {
    chat = await seedChat(t.db, world, PLANS.agreedOnConfidential);
  });

  it.each(chatRows.filter(notBlind))(
    "%s is answered differently from references nothing holds",
    async (...row) => {
      await fresh.as(world.assignee, (call) =>
        expectPresent(call, row, chat, world.assignee.personId),
      );
    },
  );
});

describe("the job's assignee, on a chat whose topic turned", () => {
  let chats: SeededChat[];
  const fresh = freshWorld(async () => {
    chats = [
      await seedChat(t.db, world, PLANS.turnedToConfidential),
      await seedChat(t.db, world, PLANS.turnedFromConfidential),
    ];
  });

  it.each(CHAT_READS)("%s names the confidential job on the chat", async (name) => {
    await fresh.as(world.assignee, async (call) => {
      for (const chat of chats) {
        const pages = await everyPage(call, name, { threadId: chat.threadId });
        // A list answers for every chat: only this chat's entry is read.
        const entries = pages.flatMap((page) =>
          Object.values(page.structuredContent ?? {})
            .flatMap((value) => (Array.isArray(value) ? value : [value]))
            .filter((entry) => JSON.stringify(entry).includes(chat.threadId)),
        );
        expect(JSON.stringify(entries), name).toContain(world.confidential.jobId);
      }
    });
  });

  it("the delivery log serves the pair's rows of every job", async () => {
    await fresh.as(world.assignee, async (call) => {
      for (const chat of chats) {
        const { onConfidentialJob, onOtherJobs } = await deliveriesOf(chat);
        expect(onConfidentialJob.length).toBeGreaterThan(0);
        const all = [...onConfidentialJob, ...onOtherJobs];
        expect(await servedOf(call, all)).toEqual(all);
      }
    });
  });

  it("the read of one chat returns the lines of every period", async () => {
    await fresh.as(world.assignee, async (call) => {
      for (const chat of chats) {
        const text = textOf(await call("get_employer_thread", { threadId: chat.threadId }));
        expect(text).toContain(chat.lines.opened);
        expect(text).toContain(chat.lines.turned);
      }
    });
  });
});

describe.each([
  ["on a job everyone sees", PLANS.agreedOnOrdinary],
  ["begun by a proposal of terms, on no job", PLANS.agreedWithoutJob],
] as const)("a member without an assignment, on terms agreed in a chat %s", (_label, plan) => {
  let chat: SeededChat;
  const fresh = freshWorld(async () => {
    chat = await seedChat(t.db, world, plan);
  });

  it.each(chatRows.filter(notBlind))(
    "%s is answered differently from references nothing holds",
    async (...row) => {
      await fresh.as(world.colleague, (call) =>
        expectPresent(call, row, chat, world.colleague.personId),
      );
    },
  );
});

const ASSIGNEE = "the job's assignee";
const MEMBER = "a member without an assignment";
const ADMIN = "an admin while an assignee remains";
const UNBOUND_KEY = "a service key bound to nobody";

describe.each([
  {
    label: "from the confidential job to a job everyone sees",
    plan: PLANS.agreedThenTurnedToOrdinary,
    // Agreed while the chat was the confidential job's: only its assignee reads those periods.
    holders: [ASSIGNEE],
    // The assignee recorded the terms: the seat's staff.
    proposers: [ASSIGNEE],
  },
  {
    label: "from a job everyone sees to the confidential job",
    plan: PLANS.agreedThenTurnedToConfidential,
    // Agreed where everyone reads: every caller's page of the chat holds the terms.
    holders: [ASSIGNEE, MEMBER, ADMIN, UNBOUND_KEY],
    // The chat is now the confidential job's: its assignee acts on it, and the admin recorded the terms.
    proposers: [ASSIGNEE, ADMIN],
  },
])("terms agreed in a chat whose topic then turned $label", ({ plan, holders, proposers }) => {
  /** The callers the keyed read answered with the seat's record. */
  const held = new Set<string>();

  describe.each([
    ...UNSEEING_CALLERS,
    [ASSIGNEE, (w: ConfidentialJobWorld) => w.assignee, (w: ConfidentialJobWorld) => w.assignee],
  ] as typeof UNSEEING_CALLERS)("%s", (caller, seat, actor) => {
    let chat: SeededChat;
    const fresh = freshWorld(async () => {
      chat = await seedChat(t.db, world, plan);
    });

    it.each(seatRows.filter(notBlind).filter(([name]) => name !== SEAT_READ))(
      "%s answers the terms, their seat and its slot as the keyed read of the seat's selection record does",
      async (name, entrance) => {
        // The chat itself is read by its own rule; only the seat is held here.
        const refs = refsOf(chat, { thread: false });
        const scene = sceneOf(chat, refs, actor(world).personId);
        const same = (tool: string, answer: ToolCallResult, missing: ToolCallResult) =>
          comparable(tool, answer, refs) === comparable(tool, missing, ABSENT_REFS);
        await fresh.as(seat(world), async (call) => {
          const keyed = { candidacyId: refs.candidacyId };
          const absentSeat = same(
            SEAT_READ,
            await call(SEAT_READ, keyed),
            await call(SEAT_READ, { candidacyId: ABSENT }),
          );
          if (!absentSeat) held.add(caller);
          const absent = absentSeat || (name === SEAT_CHAT_WRITE && !proposers.includes(caller));
          const walked = walkedInputs(entrance, scene);
          expect(walked.length, name).toBeGreaterThan(0);
          for (const { input, absent: missingInput } of walked) {
            const before = await tableDigests();
            const missing = await call(name, missingInput);
            const answer = await call(name, input);
            expect(same(name, answer, missing), name).toBe(absent);
            if (absent) expect(await tableDigests(), `${name} wrote`).toEqual(before);
          }
        });
      },
    );
  });

  it("the seat exists for the callers whose page of the chat holds the terms, and its staff", () => {
    expect([...held].sort()).toEqual([...holders].sort());
  });
});
