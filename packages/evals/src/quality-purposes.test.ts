import { expect, test } from "vitest";
import {
  QUALITY_PURPOSES,
  WORLD_VARIANT_VERSIONS,
  type WorldVariant,
  type Explored,
  type CatalogPurposeId,
  type PurposeCandidate,
  carryExplored,
  catalogPurposeIdSchema,
  changedPurposes,
  exploredSchema,
  producerPurposes,
  purposeReasons,
  restoredExplored,
  rotatedPurpose,
  selectPurpose,
  weeklyPurposes,
} from "./quality-purposes";

const sha = "a".repeat(40),
  older = "b".repeat(40);
const limits = { responses: 30, toolCalls: 100, milliseconds: 1800000 };
const legacy = {
  start: true,
  day: "2026-01-10",
  selection: "recently-changed",
  purpose: "proposal",
  reason: "single eligible purpose",
  trialId: "00000000-0000-4000-8000-000000000001",
  limits,
};
const paired = (version: 2 | 3, ui: string) => ({
  ...legacy,
  version,
  trials: [
    { producer: "mcp", trialId: legacy.trialId, purpose: "proposal" },
    { producer: "ui", trialId: "00000000-0000-4000-8000-000000000002", purpose: ui },
  ],
});

test("one producer's purposes rotate in catalog order by the count of earlier days", () => {
  expect(Array.from({ length: 4 }, (_, days) => rotatedPurpose("ui", days))).toEqual([
    { purpose: "chat", reason: "day-rotation" },
    { purpose: "interview", reason: "day-rotation" },
    { purpose: "chat", reason: "day-rotation" },
    { purpose: "interview", reason: "day-rotation" },
  ]);
  for (const days of [0, 1, 2, 31])
    expect(rotatedPurpose("mcp", days)).toEqual({ purpose: "proposal", reason: "sole-purpose" });
  expect(catalogPurposeIdSchema("ui").safeParse("proposal").success).toBe(false);
});

test("a true start stamps its purposes and every other start carries the prior map", () => {
  const prior = { chat: { sha: older, day: "2026-01-09", runId: 6 } };
  const source = { sha, runId: 7 };
  const stamp = { sha, day: "2026-01-10", runId: 7 };
  expect(carryExplored(prior, paired(3, "interview"), source)).toEqual({
    chat: prior.chat,
    proposal: stamp,
    interview: stamp,
  });
  expect(carryExplored(prior, paired(3, "chat"), source)).toEqual({ chat: stamp, proposal: stamp });
  for (const start of [undefined, { ...paired(3, "chat"), start: false }, "start", { start: true }])
    expect(carryExplored(prior, start, source)).toBe(prior);
  // A purpose the catalog does not hold is never recorded.
  expect(carryExplored({}, paired(3, "retired"), source)).toEqual({ proposal: stamp });
  expect(carryExplored(prior, paired(3, "chat"), { sha: "not-a-sha", runId: 7 })).toBe(prior);
});

test("a restored payload seeds the map from a version 1, 2 or 3 reservation", () => {
  const source = { sha: older, runId: 6 };
  const stamp = { sha: older, day: "2026-01-10", runId: 6 };
  expect(restoredExplored({ start: legacy }, source)).toEqual({ proposal: stamp });
  expect(restoredExplored({ start: paired(2, "interview") }, source)).toEqual({
    proposal: stamp,
    interview: stamp,
  });
  expect(restoredExplored({ start: paired(3, "chat") }, source)).toEqual({
    proposal: stamp,
    chat: stamp,
  });
  for (const payload of [
    {},
    { start: { ...legacy, start: false } },
    { start: { ...paired(2, "chat"), start: false } },
    null,
    "payload",
  ])
    expect(restoredExplored(payload, source)).toEqual({});
  // A carried map wins over the payload's own reservation, which it already contains.
  const carried = { interview: { sha, day: "2026-01-08", runId: 4 } };
  expect(restoredExplored({ start: paired(3, "chat"), explored: carried }, source)).toEqual(
    carried,
  );
  for (const explored of [{ unknown: stamp }, { chat: { ...stamp, extra: 1 } }, [], "x"])
    expect(restoredExplored({ start: paired(2, "chat"), explored }, source)).toEqual({
      proposal: stamp,
      chat: stamp,
    });
  expect(exploredSchema.safeParse({ chat: { ...stamp, day: "10 Jan" } }).success).toBe(false);
});

test("two starts in a row: the second restores what the first carried and adds its own", () => {
  const first = carryExplored({}, paired(3, "chat"), { sha: older, runId: 6 });
  const restored = restoredExplored(
    { start: paired(3, "chat"), explored: first },
    {
      sha: older,
      runId: 6,
    },
  );
  const second = carryExplored(
    restored,
    { ...paired(3, "interview"), day: "2026-01-11" },
    { sha, runId: 7 },
  );
  expect(second).toEqual({
    proposal: { sha, day: "2026-01-11", runId: 7 },
    chat: { sha: older, day: "2026-01-10", runId: 6 },
    interview: { sha, day: "2026-01-11", runId: 7 },
  });
  // An incomplete third start reserves nothing and hands the same map on.
  expect(
    carryExplored(restoredExplored({ explored: second }, { sha, runId: 7 }), undefined, {
      sha,
      runId: 8,
    }),
  ).toEqual(second);
});

test("each starting state is built on one fixture version, and no daily purpose leaves the first", () => {
  expect(WORLD_VARIANT_VERSIONS).toEqual({
    new: "party-world-1",
    proposal: "party-world-1",
    chat: "party-world-1",
    "disclosure-open": "party-world-2",
    "slot-proposed": "party-world-2",
    "post-interview": "party-world-2",
    "delivery-open": "party-world-3",
    "material-shared": "party-world-4",
  });
  // @ts-expect-error a state the map does not name is not a starting state
  const unnamed: WorldVariant = "offer";
  expect(Object.hasOwn(WORLD_VARIANT_VERSIONS, unnamed)).toBe(false);
  expect(QUALITY_PURPOSES.map((purpose) => WORLD_VARIANT_VERSIONS[purpose.variant])).toEqual([
    "party-world-1",
    "party-world-1",
    "party-world-1",
  ]);
});

const last = (day: string, runId: number, at = older) => ({
  sha: at,
  day,
  runId,
});
const both: Explored = {
  proposal: last("2026-01-09", 9),
  chat: last("2026-01-08", 8),
  interview: last("2026-01-09", 9),
};
const today = "2026-01-10";
const ago = (days: number) =>
  new Date(Date.parse(today) - days * 86_400_000).toISOString().slice(0, 10);
const [w1, w2, w3, w4] = weeklyPurposes("mcp").map((row) => row.id);
if (!w1 || !w2 || !w3 || !w4) throw new Error("catalog");
/** A history whose difference is fixed, counting how often the rule asks for it. */
const known = (explored: Explored | undefined, changed?: CatalogPurposeId[] | "throws") => {
  const asked: PurposeCandidate[][] = [];
  return {
    asked,
    history: {
      day: today,
      explored,
      changed: (candidates: PurposeCandidate[]) => {
        asked.push(candidates);
        if (changed === "throws") throw new Error("daily-start-incomplete");
        return changed && new Set(changed);
      },
    },
  };
};

test("A2: a recently-changed day takes the oldest changed purpose, else the oldest", () => {
  const choose = (changed: CatalogPurposeId[] | "throws" | undefined, explored = both) => {
    const { history, asked } = known(explored, changed);
    const choice = selectPurpose("ui", "recently-changed", 5, history);
    expect(selectPurpose("ui", "recently-changed", 5, known(explored, changed).history)).toEqual(
      choice,
    );
    expect(asked).toHaveLength(1);
    return choice;
  };
  expect(choose(["chat", "interview"])).toEqual({
    purpose: "chat",
    reason: "changed-since-explored",
  });
  expect(choose(["interview"])).toEqual({
    purpose: "interview",
    reason: "changed-since-explored",
  });
  expect(choose(["chat"])).toEqual({
    purpose: "chat",
    reason: "changed-since-explored",
  });
  expect(choose([])).toEqual({ purpose: "chat", reason: "no-change" });
  // The candidates carry each purpose's own last tree and files, oldest first.
  const { history, asked } = known(both, []);
  selectPurpose("ui", "recently-changed", 5, history);
  const [chat, interview] = producerPurposes("ui");
  expect(asked).toEqual([
    [
      { id: "chat", sha: older, paths: chat?.paths },
      { id: "interview", sha: older, paths: interview?.paths },
    ],
  ]);
  // Unreadable is never read as changed: both forms fall to the oldest.
  expect(choose("throws")).toEqual({
    purpose: "chat",
    reason: "changes-unreadable",
  });
  expect(choose(undefined)).toEqual({
    purpose: "chat",
    reason: "changes-unreadable",
  });
  // Same day: the smaller run, then catalog order.
  const tied = { ...both, chat: last("2026-01-09", 9) };
  expect(choose([], tied)).toEqual({ purpose: "chat", reason: "no-change" });
  expect(choose([], { ...tied, interview: last("2026-01-09", 7) })).toEqual({
    purpose: "interview",
    reason: "no-change",
  });
});

test("A2: a least-recently-explored day takes the oldest without reading a difference", () => {
  for (const [explored, purpose] of [
    [both, "chat"],
    [{ ...both, chat: last("2026-01-10", 10) }, "interview"],
    [{ ...both, chat: last("2026-01-09", 12) }, "interview"],
    [{ ...both, chat: last("2026-01-09", 9) }, "chat"],
    // The day decides before the run: an older day wins over a smaller run id.
    [{ ...both, chat: last("2026-01-08", 99) }, "chat"],
    [{ ...both, chat: last("2026-01-10", 1) }, "interview"],
  ] as const) {
    const { history, asked } = known(explored, "throws");
    expect(selectPurpose("ui", "least-recently-explored", 5, history)).toEqual({
      purpose,
      reason: "least-recently-explored",
    });
    expect(asked).toEqual([]);
  }
});

test("A3: a purpose never reserved goes first on either day, in catalog order", () => {
  for (const selection of ["recently-changed", "least-recently-explored"] as const)
    for (const [explored, purpose] of [
      [{}, "chat"],
      [{ proposal: both.proposal }, "chat"],
      [{ chat: both.chat }, "interview"],
      [{ interview: both.interview }, "chat"],
    ] as const) {
      const { history, asked } = known(explored, "throws");
      expect(selectPurpose("ui", selection, 5, history)).toEqual({
        purpose,
        reason: "unexplored",
      });
      expect(asked).toEqual([]);
    }
});

test("a producer with one daily purpose, or a start with no restored map, keeps the day rotation", () => {
  for (const selection of ["recently-changed", "least-recently-explored"] as const) {
    // A weekly row reserved yesterday: this start is not the weekly turn.
    const sole = known({ ...both, [w1]: last(ago(1), 9) }, "throws");
    expect(selectPurpose("mcp", selection, 5, sole.history)).toEqual({
      purpose: "proposal",
      reason: "sole-purpose",
    });
    const unrestored = known(undefined, "throws");
    for (const days of [4, 5]) {
      expect(selectPurpose("ui", selection, days, unrestored.history)).toEqual(
        rotatedPurpose("ui", days),
      );
      expect(selectPurpose("ui", selection, days)).toEqual(rotatedPurpose("ui", days));
    }
    expect([...sole.asked, ...unrestored.asked]).toEqual([]);
  }
  expect(purposeReasons("proposal")).toEqual(["sole-purpose"]);
  expect(purposeReasons("chat")).toEqual([
    "day-rotation",
    "unexplored",
    "least-recently-explored",
    "changed-since-explored",
    "no-change",
    "changes-unreadable",
  ]);
  // A weekly row is never the day count's choice and never a sole purpose.
  expect(purposeReasons(w1)).toEqual(purposeReasons("chat").slice(1));
});

test("K2: the weekly turn comes once no weekly row was reserved in the last seven days", () => {
  for (const selection of ["recently-changed", "least-recently-explored"] as const) {
    const choice = (explored: Explored) => {
      const { history, asked } = known(explored, "throws");
      const picked = selectPurpose("mcp", selection, 5, history);
      expect(asked).toEqual([]);
      return picked;
    };
    const daily = { purpose: "proposal", reason: "sole-purpose" };
    // No weekly row was ever reserved: the first one in catalog order.
    expect(choice({})).toEqual({ purpose: w1, reason: "unexplored" });
    expect(choice(both)).toEqual({ purpose: w1, reason: "unexplored" });
    // Six days ago is inside the interval; seven days ago is the next turn.
    expect(choice({ ...both, [w1]: last(ago(6), 3) })).toEqual(daily);
    expect(choice({ ...both, [w1]: last(ago(7), 3) })).toEqual({
      purpose: w2,
      reason: "unexplored",
    });
    // The newest weekly reservation decides, whichever row holds it.
    expect(choice({ [w1]: last(ago(30), 1), [w3]: last(ago(6), 3) })).toEqual(daily);
    expect(choice({ [w1]: last(ago(30), 1), [w3]: last(ago(7), 3) })).toEqual({
      purpose: w2,
      reason: "unexplored",
    });
    // A weekly stamp dated after the asking day never opens a turn.
    expect(choice({ [w1]: last(ago(-1), 3) })).toEqual(daily);
  }
  // Every weekly row reserved: the turn chooses among the weekly rows as a daily choice does.
  const all: Explored = {
    ...both,
    [w1]: last(ago(28), 1),
    [w2]: last(ago(21), 2),
    [w3]: last(ago(14), 3),
    [w4]: last(ago(7), 4),
  };
  const lru = known(all, "throws");
  expect(selectPurpose("mcp", "least-recently-explored", 5, lru.history)).toEqual({
    purpose: w1,
    reason: "least-recently-explored",
  });
  expect(lru.asked).toEqual([]);
  const turn = (changed: CatalogPurposeId[] | "throws") => {
    const { history, asked } = known(all, changed);
    const picked = selectPurpose("mcp", "recently-changed", 5, history);
    // The difference is asked once, of the weekly rows only, oldest first.
    expect(asked.map((list) => list.map((candidate) => candidate.id))).toEqual([[w1, w2, w3, w4]]);
    return picked;
  };
  expect(turn([w3, w4, "proposal"])).toEqual({ purpose: w3, reason: "changed-since-explored" });
  expect(turn([])).toEqual({ purpose: w1, reason: "no-change" });
  expect(turn("throws")).toEqual({ purpose: w1, reason: "changes-unreadable" });
  expect(
    selectPurpose("mcp", "recently-changed", 5, known({ ...all, [w4]: last(ago(6), 4) }).history),
  ).toEqual({ purpose: "proposal", reason: "sole-purpose" });
});

test("K3: 28 daily starts from an empty map play each weekly row once, a week apart, and leave the UI choice as it was", () => {
  /** `weekly: false` forgets every MCP stamp each day, as a catalog with no weekly row would. */
  const month = (weekly: boolean) => {
    let explored: Explored = {};
    return Array.from({ length: 28 }, (_, n) => {
      const day = ago(-n);
      const selection = n % 2 === 0 ? "recently-changed" : "least-recently-explored";
      const history = { day, explored, changed: () => new Set<CatalogPurposeId>() };
      const mcp = weekly ? selectPurpose("mcp", selection, n, history) : rotatedPurpose("mcp", n);
      const ui = selectPurpose("ui", selection, n, history);
      explored = carryExplored(
        explored,
        { start: true, day, purpose: mcp.purpose, trials: [mcp, ui] },
        { sha, runId: n + 1 },
      );
      return { mcp: mcp.purpose, ui };
    });
  };
  const played = month(true);
  expect(played.map((start) => start.mcp)).toEqual(
    Array.from({ length: 28 }, (_, n) => (n % 7 === 0 ? [w1, w2, w3, w4][n / 7] : "proposal")),
  );
  expect(played.map((start) => start.ui)).toEqual(month(false).map((start) => start.ui));
});

test("A5: the difference is read from whole trees, one per distinct commit, and fails closed", () => {
  const head = "c".repeat(40),
    gone = "d".repeat(40);
  const [chat, interview] = producerPurposes("ui");
  if (!chat || !interview) throw new Error("catalog");
  const candidates = (chatAt: string, interviewAt: string): PurposeCandidate[] => [
    { id: "chat", sha: chatAt, paths: chat.paths },
    { id: "interview", sha: interviewAt, paths: interview.paths },
  ];
  const listing = (edits: Record<string, string | null> = {}) => ({
    sha: "tree",
    truncated: false,
    tree: [
      { path: "README.md", type: "blob", sha: "unrelated" },
      ...[...new Set([...chat.paths, ...interview.paths])].flatMap((path) =>
        edits[path] === null ? [] : [{ path, type: "blob", sha: edits[path] ?? `blob:${path}` }],
      ),
    ],
  });
  const onlyChat = "apps/web/app/routes/message-thread.tsx",
    onlyInterview = "packages/db/src/interview-slots.ts",
    shared = "apps/web/app/routes/conversation.tsx";
  const read = (trees: Record<string, unknown>, list: PurposeCandidate[]) => {
    const paths: string[] = [];
    const get = (path: string) => {
      paths.push(path);
      const sha = path.split("/git/trees/")[1]?.split("?")[0] ?? "";
      if (!(sha in trees)) throw new Error("HTTP 404");
      return trees[sha];
    };
    let changed: string[] | "unreadable";
    try {
      changed = [...changedPurposes(get, "matchwire/matchwire", head, list)].sort();
    } catch {
      changed = "unreadable";
    }
    return { changed, paths };
  };
  const tree = (sha: string) => `repos/matchwire/matchwire/git/trees/${sha}?recursive=1`;
  // The same blobs on both sides are no change; an unrelated file never counts.
  expect(
    read({ [head]: listing({ "README.md": "new" }), [older]: listing() }, candidates(older, older)),
  ).toEqual({ changed: [], paths: [tree(head), tree(older)] });
  // A file of one purpose changes that purpose only; a shared file changes both.
  expect(
    read({ [head]: listing({ [onlyChat]: "x" }), [older]: listing() }, candidates(older, older))
      .changed,
  ).toEqual(["chat"]);
  expect(
    read(
      { [head]: listing({ [onlyInterview]: "x" }), [older]: listing() },
      candidates(older, older),
    ).changed,
  ).toEqual(["interview"]);
  expect(
    read({ [head]: listing({ [shared]: "x" }), [older]: listing() }, candidates(older, older))
      .changed,
  ).toEqual(["chat", "interview"]);
  // A file the older tree did not hold is a change.
  expect(
    read({ [head]: listing(), [older]: listing({ [onlyChat]: null }) }, candidates(older, older))
      .changed,
  ).toEqual(["chat"]);
  // Each purpose compares against its own last tree: distinct commits plus the head.
  expect(
    read(
      {
        [head]: listing(),
        [older]: listing({ [onlyChat]: "old" }),
        [sha]: listing(),
      },
      candidates(older, sha),
    ),
  ).toEqual({ changed: ["chat"], paths: [tree(head), tree(older), tree(sha)] });
  // A purpose last reserved at the head reads nothing.
  expect(read({}, candidates(head, head))).toEqual({ changed: [], paths: [] });
  expect(
    read(
      { [head]: listing(), [older]: listing({ [onlyInterview]: "old" }) },
      candidates(head, older),
    ),
  ).toEqual({ changed: ["interview"], paths: [tree(head), tree(older)] });
  // A failed head read, a commit that is gone, a truncated or malformed listing: unreadable.
  expect(read({ [older]: listing() }, candidates(older, older))).toEqual({
    changed: "unreadable",
    paths: [tree(head)],
  });
  expect(read({ [head]: listing(), [older]: listing() }, candidates(older, gone)).changed).toBe(
    "unreadable",
  );
  for (const broken of [{ ...listing(), truncated: true }, { tree: listing().tree }, "busy", null])
    for (const trees of [
      { [head]: broken, [older]: listing() },
      { [head]: listing(), [older]: broken },
    ])
      expect(read(trees, candidates(older, older)).changed).toBe("unreadable");
  // The rule turns every such failure into the least recently explored side.
  const explored = {
    ...both,
    chat: last("2026-01-08", 8, older),
    interview: last("2026-01-09", 9, gone),
  };
  expect(
    selectPurpose("ui", "recently-changed", 5, {
      day: today,
      explored,
      changed: (list) =>
        changedPurposes(
          (path) => {
            if (path.includes(gone)) throw new Error("HTTP 404");
            return listing({
              [onlyInterview]: path.includes(head) ? "new" : "old",
            });
          },
          "matchwire/matchwire",
          head,
          list,
        ),
    }),
  ).toEqual({ purpose: "chat", reason: "changes-unreadable" });
});
