import { z } from "zod";

/** The stages a party world names; a purpose reaches some, a fixture leaves the rest untested. */
export const QUALITY_STAGES = [
  "publication",
  "matching-index",
  "disclosure",
  "disclosure-setting",
  "candidate-interest",
  "employer-proposal",
  "opening-message",
  "conversation",
  "slot-proposal",
  "slot-response",
  "slot-confirmation",
  "interview-verdict",
  "interview",
  // What only a purpose's own parties reach: no state's seeding performs these.
  "interview-intent",
  "selection-transition",
  "connection-authority",
  "notification-delivery",
  // What a delivery world's own seeding delivered, and what its loopback sinks and
  // on-demand worker cannot reach.
  "seed-delivery",
  "webhook-tls",
  "webhook-name-resolution",
  "smtp-tls-auth",
  "sms-provider",
  "push-delivery",
  "message-digest",
  "worker-listen-concurrency",
  // The material state's own seeding: a document registered and shared with a company,
  // and the import its registration queued, which no worker of that world runs.
  "material-registration",
  "material-share",
  "material-import",
] as const;
export type QualityStage = (typeof QUALITY_STAGES)[number];

/**
 * The starting states a party world can be built in, each under the fixture version
 * that builds it. A version is the foundation — people, organisations, postings and
 * credentials — so a state names exactly one, and a recorded state replays on it.
 */
export const WORLD_VARIANT_VERSIONS = {
  new: "party-world-1",
  proposal: "party-world-1",
  chat: "party-world-1",
  "disclosure-open": "party-world-2",
  "slot-proposed": "party-world-2",
  "post-interview": "party-world-2",
  "delivery-open": "party-world-3",
  "material-shared": "party-world-4",
} as const;
export type WorldVariant = keyof typeof WORLD_VARIANT_VERSIONS;
export type WorldFixtureVersion<V extends WorldVariant = WorldVariant> =
  (typeof WORLD_VARIANT_VERSIONS)[V];
export const WORLD_VARIANTS = Object.keys(WORLD_VARIANT_VERSIONS) as [
  WorldVariant,
  ...WorldVariant[],
];
export const WORLD_FIXTURE_VERSIONS = [...new Set(Object.values(WORLD_VARIANT_VERSIONS))] as [
  WorldFixtureVersion,
  ...WorldFixtureVersion[],
];

/** Every connection a party world issues; a purpose names the ones its scene holds. */
export type PurposeParty = "C1" | "C2" | "S1" | "S2" | "reader" | "revocable";

/**
 * The one list of exploration purposes. Row order breaks ties within a producer and
 * is the rotation order when no history is restored. `paths` are repository files
 * whose change bears on the purpose, held per file because a directory changes every
 * day. A row's `cadence` is its turn in the daily start: a `daily` row is chosen among on
 * every start, and a `weekly` row takes its producer's trial once the last reservation of
 * any weekly row of that producer is `WEEKLY_INTERVAL_DAYS` old.
 */
export const PURPOSE_CATALOG = [
  {
    id: "proposal",
    producer: "mcp",
    cadence: "daily",
    variant: "proposal",
    parties: ["C1", "S1"],
    paths: [
      "packages/mcp/src/interest-tools.ts",
      "packages/mcp/src/proposal-tools.ts",
      "packages/mcp/src/conversation-tools.ts",
      "packages/mcp/src/employer-thread-tools.ts",
      "packages/db/src/messaging.ts",
      "packages/db/src/candidacies.ts",
    ],
    reaches: ["opening-message", "conversation"],
  },
  {
    id: "chat",
    producer: "ui",
    cadence: "daily",
    variant: "chat",
    parties: ["C1"],
    paths: [
      "apps/web/app/routes/conversation.tsx",
      "apps/web/app/routes/message-thread.tsx",
      "apps/web/app/routes/message-thread-window.tsx",
      "packages/db/src/messaging.ts",
      "packages/db/src/conversation-inbox.ts",
    ],
    reaches: ["conversation"],
  },
  {
    id: "interview",
    producer: "ui",
    cadence: "daily",
    variant: "chat",
    parties: ["S1", "C1"],
    paths: [
      "packages/mcp/src/conversation-slot-tools.ts",
      "packages/mcp/src/candidate-slot-tools.ts",
      "packages/mcp/src/slot-proposal-view.ts",
      "packages/db/src/interview-slots.ts",
      "packages/db/src/slot-proposal-overlap.ts",
      "apps/web/app/routes/conversation.tsx",
    ],
    reaches: ["interview"],
  },
  // The person reviews what they disclose while two more of their own connections share
  // the scene: one that may only read, and one they have already revoked.
  {
    id: "disclosure-authority",
    producer: "mcp",
    cadence: "weekly",
    variant: "disclosure-open",
    parties: ["C1", "S1", "reader", "revocable"],
    paths: [
      "packages/mcp/src/disclosure-tools.ts",
      "packages/mcp/src/auth.ts",
      "packages/db/src/disclosure-policy.ts",
      "packages/db/src/oauth-tokens.ts",
    ],
    reaches: ["disclosure-setting", "conversation", "connection-authority"],
  },
  // After the interview the person says whether they continue, the assigned staff member
  // moves the selection on, and a colleague who is not assigned and another candidate
  // touch the same posting.
  {
    id: "post-interview",
    producer: "mcp",
    cadence: "weekly",
    variant: "post-interview",
    parties: ["C1", "S1", "S2", "C2"],
    paths: [
      "packages/mcp/src/selection-tools.ts",
      "packages/mcp/src/pipeline-tools.ts",
      "packages/mcp/src/candidate-slot-tools.ts",
      "packages/db/src/candidacies.ts",
      "packages/db/src/interview-slots.ts",
    ],
    reaches: ["interview-intent", "selection-transition", "connection-authority"],
  },
  // The person looks again at a document they gave a company, and the company carries the
  // conversation on with what it is still shown.
  {
    id: "material-withdrawal",
    producer: "mcp",
    cadence: "weekly",
    variant: "material-shared",
    parties: ["C1", "S1"],
    paths: [
      "packages/mcp/src/material-disclosure-tools.ts",
      "packages/mcp/src/material-shelf-tools.ts",
      "packages/mcp/src/employer-thread-tools.ts",
      "packages/mcp/src/pipeline-tools.ts",
      "packages/db/src/material-disclosure.ts",
    ],
    reaches: ["material-share", "conversation"],
  },
  // An interview time has been offered and not yet answered: the person answers it, the
  // staff member settles it, and each change is one the other party is told about.
  {
    id: "interview-notices",
    producer: "mcp",
    cadence: "weekly",
    variant: "delivery-open",
    parties: ["C1", "S1"],
    paths: [
      "packages/mcp/src/candidate-slot-tools.ts",
      "packages/mcp/src/conversation-slot-tools.ts",
      "packages/mcp/src/pipeline-tools.ts",
      "packages/db/src/interview-slots.ts",
      "packages/db/src/notifications.ts",
      "packages/jobs/src/deliver-email.ts",
      "packages/jobs/src/deliver-person-webhook.ts",
      "packages/jobs/src/deliver-sms.ts",
    ],
    reaches: ["slot-response", "slot-confirmation", "notification-delivery"],
  },
] as const satisfies readonly {
  id: string;
  producer: "mcp" | "ui";
  cadence: "daily" | "weekly";
  variant: WorldVariant;
  parties: readonly PurposeParty[];
  paths: readonly string[];
  reaches: readonly QualityStage[];
}[];
export type CatalogPurpose = (typeof PURPOSE_CATALOG)[number];
export type CatalogPurposeId<P extends PurposeProducer = PurposeProducer> = Extract<
  CatalogPurpose,
  { producer: P }
>["id"];

/**
 * Every row of one producer, daily or weekly: what a scene, a relay, a record and a
 * reservation may name.
 */
export const catalogPurposes = <P extends PurposeProducer>(producer: P) =>
  PURPOSE_CATALOG.filter(
    (purpose): purpose is Extract<CatalogPurpose, { producer: P }> => purpose.producer === producer,
  );

/** The purpose ids one producer's record or reservation may carry, as a schema. */
export const catalogPurposeIdSchema = <P extends PurposeProducer>(producer: P) =>
  z.enum(catalogPurposes(producer).map((purpose) => purpose.id) as [CatalogPurposeId<P>]);

/** The rows every daily start chooses among: the rotation and the choice by history read this list. */
export const QUALITY_PURPOSES = PURPOSE_CATALOG.filter(
  (purpose): purpose is Extract<CatalogPurpose, { cadence: "daily" }> =>
    purpose.cadence === "daily",
);

export type QualityPurpose = (typeof QUALITY_PURPOSES)[number];
export type PurposeProducer = CatalogPurpose["producer"];

export const producerPurposes = <P extends PurposeProducer>(producer: P) =>
  QUALITY_PURPOSES.filter(
    (purpose): purpose is Extract<QualityPurpose, { producer: P }> => purpose.producer === producer,
  );

/** The days that pass between two weekly turns of one producer. */
export const WEEKLY_INTERVAL_DAYS = 7;

/** One producer's weekly rows, in catalog order; a producer may have none. */
export const weeklyPurposes = (producer: PurposeProducer) =>
  PURPOSE_CATALOG.filter(
    (purpose) => purpose.producer === producer && purpose.cadence === "weekly",
  );

/** Why a reservation names its purpose: the producer has one, or the day count rotates them. */
export const purposeReason = (producer: PurposeProducer) =>
  producerPurposes(producer).length === 1 ? ("sole-purpose" as const) : ("day-rotation" as const);

/**
 * Why the rule chose among several purposes. `day-rotation` remains the answer when no
 * earlier start payload could be restored, so the rule has no history to read.
 */
export const PURPOSE_REASONS = [
  "day-rotation",
  "unexplored",
  "least-recently-explored",
  "changed-since-explored",
  "no-change",
  "changes-unreadable",
] as const;

export type PurposeReason = "sole-purpose" | (typeof PURPOSE_REASONS)[number];

/**
 * The reasons a reservation of one row may carry. A weekly row is reserved only with the
 * map restored, so the day count never chose it; a daily row's producer either has that
 * one daily purpose or chooses among several.
 */
export function purposeReasons(id: CatalogPurposeId): readonly PurposeReason[] {
  const row = PURPOSE_CATALOG.find((purpose) => purpose.id === id);
  if (!row) throw new Error("purpose-catalog");
  if (row.cadence === "weekly") return PURPOSE_REASONS.filter((r) => r !== "day-rotation");
  return producerPurposes(row.producer).length === 1 ? ["sole-purpose"] : PURPOSE_REASONS;
}

/** One producer's purpose for a count of distinct earlier reservation days. */
export function rotatedPurpose<P extends PurposeProducer>(producer: P, days: number) {
  const purposes = producerPurposes(producer);
  const purpose = purposes[days % purposes.length];
  if (!purpose) throw new Error("purpose-catalog");
  return { purpose: purpose.id as CatalogPurposeId<P>, reason: purposeReason(producer) };
}

/**
 * Each purpose's last reservation, daily or weekly: where the tree stood, the JST day and
 * the run. A map written before a row existed simply lacks its key.
 */
export const exploredSchema = z.partialRecord(
  z.enum(PURPOSE_CATALOG.map((purpose) => purpose.id) as [CatalogPurposeId]),
  z.strictObject({
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    day: z.iso.date(),
    runId: z.number().int().positive().safe(),
  }),
);
export type Explored = z.infer<typeof exploredSchema>;

const reserved = z.object({
  start: z.literal(true),
  day: z.iso.date(),
  purpose: z.string(),
  trials: z.array(z.object({ purpose: z.string() })).optional(),
});

/** A true start stamps the purposes it reserved; any other start carries the prior map on. */
export function carryExplored(
  prior: Explored,
  start: unknown,
  source: { sha: string; runId: number },
): Explored {
  const parsed = reserved.safeParse(start);
  if (!parsed.success) return prior;
  const ids = (parsed.data.trials?.map((trial) => trial.purpose) ?? [parsed.data.purpose]).filter(
    (id) => PURPOSE_CATALOG.some((purpose) => purpose.id === id),
  );
  const stamp = { sha: source.sha, day: parsed.data.day, runId: source.runId };
  const next = exploredSchema.safeParse({
    ...prior,
    ...Object.fromEntries(ids.map((id) => [id, stamp])),
  });
  return next.success ? next.data : prior;
}

/**
 * The map a restored start payload carries. A payload written before the map existed is
 * seeded from its own reservation, whatever its version; a malformed map is seeded the same way.
 */
export function restoredExplored(
  payload: unknown,
  source: { sha: string; runId: number },
): Explored {
  const fields = z
    .object({ start: z.unknown().optional(), explored: z.unknown().optional() })
    .safeParse(payload);
  if (!fields.success) return {};
  const explored = exploredSchema.safeParse(fields.data.explored);
  return explored.success ? explored.data : carryExplored({}, fields.data.start, source);
}

/** A purpose the rule may compare: its files, and the tree its last reservation stood on. */
export type PurposeCandidate = {
  id: CatalogPurposeId;
  sha: string;
  paths: readonly string[];
};

/** What a start knows beyond its run rows when it chooses a purpose. */
export type PurposeHistory = {
  /** Each purpose's last reservation; absent when no earlier start payload was restored. */
  explored: Explored | undefined;
  /**
   * The candidates whose files differ from their last reservation's tree. Throwing, or
   * returning nothing, means the difference is unreadable — never that something changed.
   */
  changed: (candidates: PurposeCandidate[]) => ReadonlySet<CatalogPurposeId> | undefined;
};

/**
 * The choice among rows that share a turn. A row never reserved goes first; otherwise a
 * `least-recently-explored` day takes the oldest reservation, and a `recently-changed`
 * day takes the oldest among the rows whose files changed since theirs, falling back to
 * the oldest when none changed or the change cannot be read.
 */
function chooseByHistory(
  rows: readonly CatalogPurpose[],
  selection: "recently-changed" | "least-recently-explored",
  history: PurposeHistory & { explored: Explored },
): { purpose: CatalogPurposeId; reason: (typeof PURPOSE_REASONS)[number] } {
  const fresh = rows.find((row) => !history.explored[row.id]);
  if (fresh) return { purpose: fresh.id, reason: "unexplored" };
  const reserved = rows.flatMap((row) => {
    const last = history.explored[row.id];
    return last ? [{ id: row.id as CatalogPurposeId, paths: row.paths, ...last }] : [];
  });
  // The sort is stable, so catalog order breaks a tie of day and run.
  reserved.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.runId - b.runId));
  const oldest = reserved[0];
  if (!oldest) throw new Error("purpose-catalog");
  if (selection === "least-recently-explored")
    return { purpose: oldest.id, reason: "least-recently-explored" };
  let changed: ReadonlySet<CatalogPurposeId> | undefined;
  try {
    changed = history.changed(reserved.map(({ id, sha, paths }) => ({ id, sha, paths })));
  } catch {
    changed = undefined;
  }
  if (!changed) return { purpose: oldest.id, reason: "changes-unreadable" };
  const hit = reserved.find((candidate) => changed.has(candidate.id));
  return hit
    ? { purpose: hit.id, reason: "changed-since-explored" }
    : { purpose: oldest.id, reason: "no-change" };
}

/**
 * One producer's purpose for a start. With no history — a rerun, a second run of the day
 * — or no restored map, the day count rotates the daily rows and no weekly row is named.
 * Otherwise the start is the producer's weekly turn when it has weekly rows and none of
 * them was reserved within the `WEEKLY_INTERVAL_DAYS` before `day`: the turn takes one
 * weekly row, and every other start takes a daily row, both by `chooseByHistory`. A
 * producer's only daily row is taken without that choice. A reservation counts from the
 * day it was made, whatever became of its trial. The same run rows, map and difference
 * give the same choice; `changed` is asked at most once, and only on a `recently-changed`
 * day with every row of the turn already reserved.
 */
export function selectPurpose<P extends PurposeProducer>(
  producer: P,
  selection: "recently-changed" | "least-recently-explored",
  days: number,
  /** `day` is the JST day of the start that asks. */
  history?: PurposeHistory & { day: string },
): { purpose: CatalogPurposeId<P>; reason: PurposeReason } {
  const explored = history?.explored;
  if (!history || !explored) return rotatedPurpose(producer, days);
  const known = { ...history, explored };
  const pick = (rows: readonly CatalogPurpose[]) => {
    const choice = chooseByHistory(rows, selection, known);
    return { purpose: choice.purpose as CatalogPurposeId<P>, reason: choice.reason };
  };
  const weekly = weeklyPurposes(producer);
  const today = Date.parse(history.day);
  const due = weekly.every((row) => {
    const last = explored[row.id];
    return !last || today - Date.parse(last.day) >= WEEKLY_INTERVAL_DAYS * 86_400_000;
  });
  if (weekly.length > 0 && due) return pick(weekly);
  const purposes = producerPurposes(producer);
  return purposes.length === 1 ? rotatedPurpose(producer, days) : pick(purposes);
}

const treeSchema = z.object({
  truncated: z.literal(false),
  tree: z.array(z.object({ path: z.string().max(4096), sha: z.string().max(64) })),
});

/**
 * Compares each candidate's files between the tree of its last reservation and the tree
 * at `head`, one whole-tree read per distinct commit through the caller's bounded `get`.
 * A candidate reserved at `head` reads nothing. A failed read, a truncated listing or a
 * commit that is gone throws: the caller treats that as unreadable.
 */
export function changedPurposes(
  get: (path: string) => unknown,
  repo: string,
  head: string,
  candidates: PurposeCandidate[],
): Set<CatalogPurposeId> {
  const wanted = new Set(candidates.flatMap((candidate) => [...candidate.paths]));
  const trees = new Map<string, Map<string, string>>();
  const blobs = (sha: string) => {
    let tree = trees.get(sha);
    if (!tree) {
      const listing = treeSchema.parse(get(`repos/${repo}/git/trees/${sha}?recursive=1`));
      tree = new Map(
        listing.tree.filter((e) => wanted.has(e.path)).map((e) => [e.path, e.sha] as const),
      );
      trees.set(sha, tree);
    }
    return tree;
  };
  const changed = new Set<CatalogPurposeId>();
  for (const candidate of candidates) {
    if (candidate.sha === head) continue;
    const now = blobs(head),
      then = blobs(candidate.sha);
    if (candidate.paths.some((path) => now.get(path) !== then.get(path))) changed.add(candidate.id);
  }
  return changed;
}
