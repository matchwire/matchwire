import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CredentialRealm } from "@matchwire/db";
import type { ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedViewer } from "./auth";
import { createMcpServer } from "./server";
import {
  CANDIDATE_ONLY_TOOL_COUNT,
  CANDIDATE_ONLY_TOOL_NAMES,
} from "./testing/candidate-only-tools";
import { renderToolSurface } from "./tool-surface";
import { productTools } from "./tools";

/**
 * Additive-only guard for the tool surface, extending the document
 * contracts' discipline (ADR-0065, `packages/schema/src/contracts.test.ts`)
 * to everything `tools/list` shows an external agent: the committed
 * per-tool snapshots under `contracts/tools/` must match the WIRE-level
 * `client.listTools()` response byte-for-byte — drift in either direction
 * fails, including drift introduced by an SDK or zod bump (that IS a surface
 * change and must be reviewed). After an intentional, additive change
 * regenerate with `pnpm --filter @matchwire/mcp exec vitest run -u` and review the
 * diff: removing a tool or a field, adding a REQUIRED input field, or
 * tightening a type is a breaking change and is not allowed within a tool's
 * contract major (ADR-0073). A tool whose surface breaks declares its next
 * major in {@link TOOL_CONTRACT_MAJORS}; its snapshot then lives at
 * `tools/<name>.v<major>.json` and the previous major's file is deleted (a
 * tool contract is a snapshot of the live `tools/list`, so no persisted data
 * carries the old shape). See `../contracts/README.md`.
 */

// The same DB-free module mocks as server.test.ts: the tool registry
// references these at module-evaluation time, and the surface must be
// enumerable in the unit lane without any configured database.
vi.mock("@matchwire/rag", () => ({
  search: vi.fn(),
  matchJobsForPerson: vi.fn(),
  matchPersonsForJob: vi.fn(),
  matchDegradation: vi.fn(),
  searchJobsForViewer: vi.fn(),
  QueryEmbeddingUnavailableError: class extends Error {},
}));
vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => ({}) as never),
  // Referenced at module-evaluation time by the tool registry.
  SAVED_SEARCH_LIMIT: 50,
  // Referenced at module-evaluation time by the report tools' jobIds input.
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

const viewer: ViewerContext = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "employer" };

// The snapshot census covers the FULL core registry under the lane's community
// pin: no bundle adds to the wire, so the two-way index diff sweeps exactly
// `productTools`. A tool defined outside this repository snapshots its surface
// beside its own definition (`../contracts/README.md`).

async function connectedClient(realm: CredentialRealm = resolved.realm) {
  const server = createMcpServer({ ...resolved, realm });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Aggregate every `tools/list` page — the snapshot covers the WHOLE surface. */
async function listAllTools(client: Client) {
  const tools: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? undefined : { cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return tools;
}

/**
 * Each tool's contract major — the version segment of its snapshot file.
 * Absent = 1. A tool moves here only with a breaking change to its own wire
 * surface, declared in the PR body; the old major's snapshot is deleted in
 * the same change, never frozen beside the new one.
 */
const TOOL_CONTRACT_MAJORS: Readonly<Record<string, number>> = {
  // The thread's slot field became `interviewSlots` (v2), then the topic
  // became a kind-discriminated union — a job, or the agreed terms — so a
  // topic's `jobId` is no longer guaranteed (v3, ADR-0229); the list face
  // takes the same union (v2). The thread detail moved again below.
  list_employer_threads: 2,
  cancel_interview_slot: 2,
  confirm_interview_slot: 2,
  propose_conversation_interview_slot: 2,
  propose_interview_slot: 2,
  record_interview_intent: 2,
  record_interview_verdict: 2,
  respond_interview_slot: 2,
  // The candidacy snapshot's `jobId` became nullable and `agreementId`
  // joined it — the record's seat is a job's or the agreed terms (ADR-0229);
  // the two details also took the pair's chat (`threadId`). The two detail
  // reads had already moved once for the slot shape above; the pipeline
  // detail moved again below. All seven candidacy tools then lost `origin`,
  // which only ever held `external`.
  get_selection: 4,
  list_selections: 3,
  withdraw_from_selection: 3,
  transition_candidacy: 3,
  convert_candidacy: 3,
  list_pipeline_candidacies: 2,
  // The output keys were renamed (`conversations` / `conversation`) and
  // `jobId` became nullable: one chat per company with the job as its topic
  // (v2); the topic then became a kind-discriminated union — a job, or the
  // agreed terms (v3, ADR-0229).
  list_conversations: 3,
  get_conversation: 4,
  get_patrol_digest: 2,
  search: 2,
  // Each suggestion dropped `type`, which only ever held one value (v4).
  list_candidate_suggestions: 4,
  dismiss_suggestion: 2,
  list_notification_deliveries: 2,
  // Personal webhooks no longer accept counter_request_received in a new filter.
  create_person_webhook_endpoint: 2,
  update_person_webhook_endpoint: 2,
  answer_proposal: 3,
  get_proposal: 3,
  // The material request's `jobId` became nullable and `agreementId` joined
  // it — the ask rides the pair's seat, a job's or the agreed terms
  // (ADR-0229), and the page entry's `jobTitle` followed; the two employer
  // detail reads embed the same contract, so they move again (v4).
  list_material_requests: 2,
  request_material: 2,
  share_material: 2,
  decline_material_request: 2,
  get_pipeline_candidacy: 5,
  get_employer_thread: 5,
  reply_to_conversation: 2,
  reply_to_candidate: 2,
  // The evaluation request's `jobId` became nullable and `agreementId` joined
  // it — the request rides the seat of the interview it is about, a job's or
  // the agreed terms (ADR-0229); the filing verb echoes the same contract, so
  // it moves with the four.
  list_evaluation_requests: 2,
  get_evaluation_request: 2,
  save_evaluation_request_item: 2,
  cancel_evaluation_request: 2,
  // The rollup row's `jobId` became nullable and `agreementId` joined it —
  // the evaluation rides the seat of the request it was saved on, a job's or
  // the agreed terms (ADR-0229).
  get_candidate_evaluation: 2,
  get_candidate_report: 2,
  request_evaluation: 2,
  // The embedded job posting's per-entry occupation provenance narrowed to
  // `manual` alone (job posting 2.0.0): the machine-inferred value retired
  // with the job-occupation classification, so every tool that embeds the
  // posting, a search hit over it or a proposal around it moves together.
  create_job_posting: 2,
  update_job_posting: 2,
  get_job_posting: 2,
  list_job_postings: 2,
  list_jobs_in_frame: 2,
  search_job_postings: 2,
  list_proposal_options: 2,
  match: 2,
  recommend_jobs: 2,
};

/** The committed snapshot file name of one tool: `<name>.v<major>.json`. */
function contractFileOf(name: string, majors: Readonly<Record<string, number>>): string {
  return `${name}.v${majors[name] ?? 1}.json`;
}

/**
 * The two-way index diff between the committed snapshot files and the
 * registered tool names. `toMatchFileSnapshot` alone never notices an ORPHAN
 * file (a tool deleted from the registry leaves its snapshot behind, and no
 * assertion runs against it), so this set comparison is the deletion guard —
 * and, through the majors, the guard against a superseded major's file
 * surviving beside the current one.
 */
function toolSurfaceIndexDiff(
  committedFiles: readonly string[],
  toolNames: readonly string[],
  majors: Readonly<Record<string, number>> = TOOL_CONTRACT_MAJORS,
): { orphans: string[]; missing: string[] } {
  const expected = new Set(toolNames.map((name) => contractFileOf(name, majors)));
  const actual = new Set(committedFiles);
  return {
    orphans: [...actual].filter((file) => !expected.has(file)).sort(),
    missing: [...expected].filter((file) => !actual.has(file)).sort(),
  };
}

const SNAPSHOT_DIR = fileURLToPath(new URL("../contracts/tools/", import.meta.url));

/** The seam's own input contract — it carries the same `origin` description as the tools. */
const POST_MESSAGE_INPUT_CONTRACT = fileURLToPath(
  new URL("../../schema/contracts/post-message-input.v2.schema.json", import.meta.url),
);

/**
 * Every `description` string in a contract document, depth-first — the tool
 * description and every `.describe` transcription under inputSchema /
 * outputSchema, however deeply nested — each with its JSON path so a hit
 * names its place.
 */
function descriptionsOf(
  node: unknown,
  path = "$",
  out: { path: string; text: string }[] = [],
): { path: string; text: string }[] {
  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      descriptionsOf(item, `${path}[${index}]`, out);
    });
  } else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "description" && typeof value === "string") {
        out.push({ path: `${path}.description`, text: value });
      } else {
        descriptionsOf(value, `${path}.${key}`, out);
      }
    }
  }
  return out;
}

/**
 * Wording a contract description once carried and no longer may, read as
 * patterns so a respelling (a determiner swapped or dropped, a plural, one
 * space or hyphen for the underscore) cannot slip past: the promise that an OPERATOR re-issues a failed
 * delivery — no operator path calls the seam's re-send, so a caller's whole
 * truth is "never send it again; the counterpart may not have been
 * notified" — and the negotiation messages that were once reserved
 * (abandoned, ADR-0119).
 */
const RETIRED_DESCRIPTION_WORDING: readonly RegExp[] = [
  /\bby (?:(?:an?|the|any) )?operators?\b/i,
  /\bstage ?2\+/i,
  /\bcounter[ _-]?offers?\b/i,
  /\bhides?\b[^.]*\bdismissed\b/i,
];

/** Every description that still carries a retired wording, as `<file> <path>: <matched text>`. */
function retiredWordingHits(documents: ReadonlyMap<string, unknown>): string[] {
  const hits: string[] = [];
  for (const [file, document] of documents) {
    for (const { path, text } of descriptionsOf(document)) {
      for (const pattern of RETIRED_DESCRIPTION_WORDING) {
        const hit = pattern.exec(text);
        if (hit) hits.push(`${file} ${path}: ${hit[0]}`);
      }
    }
  }
  return hits;
}

/**
 * The names an ADR ban below must sweep, and the floors that keep the sweep
 * honest.
 *
 * NOT a server's `tools/list`. The surface is realm-split (ADR-0171) and
 * `connectedClient()` defaults to the employer face, so `server.ts`'s
 * registration skip would hide every candidate-only tool — the material shelf's
 * among them — from bans whose own names say "the registry". The snapshot
 * tests below already union both faces for exactly this reason; sweeping
 * `productTools` needs no server at all and is edition-independent besides.
 *
 * The floors are the anti-vacuity half: a `for` over an empty array passes
 * unconditionally, and a sweep that narrowed back to one face would pass just
 * as quietly.
 *
 * The count itself comes from `./testing/candidate-only-tools` because a floor
 * is exactly the shape that rots green; the EQUALITY pin below removes the rot.
 */
function registryNamesForBanSweep(): readonly string[] {
  const names = productTools.map((tool) => tool.name);
  expect(CANDIDATE_ONLY_TOOL_NAMES.length).toBeGreaterThanOrEqual(CANDIDATE_ONLY_TOOL_COUNT);
  expect(CANDIDATE_ONLY_TOOL_NAMES).toEqual(
    expect.arrayContaining(["list_materials", "register_material", "retry_material_import"]),
  );
  // The floors bind what is RETURNED, not a module constant beside it: a
  // future edit that narrowed this back to one realm's face would otherwise
  // satisfy every assertion above while sweeping nothing new.
  expect(names).toEqual(expect.arrayContaining([...CANDIDATE_ONLY_TOOL_NAMES]));
  expect(names.length).toBe(productTools.length);
  return names;
}

/** Every published datetime pattern retains minute and second precision. */
function checkDatetimePrecision(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  const node = value as Record<string, unknown>;
  let count = 0;
  if (node.format === "date-time" && typeof node.pattern === "string") {
    const pattern = new RegExp(node.pattern);
    for (const text of ["2000-02-29T12:34Z", "2000-02-29T12:34:56Z", "2000-02-29T12:34:56.123Z"])
      expect(pattern.test(text), text).toBe(true);
    for (const text of ["1900-02-29T12:34Z", "2000-02-29T24:00Z", "2000-02-29T12:34"])
      expect(pattern.test(text), text).toBe(false);
    count++;
  }
  return (
    count +
    Object.values(node).reduce<number>((sum, child) => sum + checkDatetimePrecision(child), 0)
  );
}

describe("tool-surface snapshots", () => {
  it("EVERY tool's wire surface (both realm faces) matches its committed snapshot byte-for-byte", async () => {
    // The surface is realm-split (ADR-0171): a candidate-only tool never
    // appears on the employer face, so byte-verifying one face silently
    // stops verifying the other's snapshots — sweep the union.
    const asCandidate = await connectedClient("candidate");
    const asEmployer = await connectedClient("employer");
    try {
      const byName = new Map<string, Awaited<ReturnType<Client["listTools"]>>["tools"][number]>();
      for (const tool of [
        ...(await listAllTools(asEmployer.client)),
        ...(await listAllTools(asCandidate.client)),
      ]) {
        if (!byName.has(tool.name)) byName.set(tool.name, tool);
      }
      expect(byName.size).toBeGreaterThan(0);
      let datetimePatterns = 0;
      for (const tool of byName.values()) {
        // Key-existence first: a snapshot without these fields would "match"
        // an equally hollow committed file, so pin the required shape here.
        expect(tool.name, "every tool has a name").toBeTruthy();
        expect(tool.inputSchema, `${tool.name} inputSchema`).toBeDefined();
        expect(tool.outputSchema, `${tool.name} outputSchema`).toBeDefined();
        expect(tool.annotations, `${tool.name} annotations`).toBeDefined();
        datetimePatterns +=
          checkDatetimePrecision(tool.inputSchema) + checkDatetimePrecision(tool.outputSchema);
        await expect(renderToolSurface(tool)).toMatchFileSnapshot(
          `../contracts/tools/${contractFileOf(tool.name, TOOL_CONTRACT_MAJORS)}`,
        );
      }
      expect(datetimePatterns).toBeGreaterThan(0);
    } finally {
      await asCandidate.close();
      await asEmployer.close();
    }
  });

  it("the snapshot directory and the registry agree in BOTH directions (no orphans, no missing)", async () => {
    // The census is the UNION of the two faces: the surface is realm-split
    // (ADR-0171), and a snapshot has to have a home on one face or the other.
    const asCandidate = await connectedClient("candidate");
    const asEmployer = await connectedClient("employer");
    try {
      const names = [
        ...new Set([
          ...(await listAllTools(asCandidate.client)).map((tool) => tool.name),
          ...(await listAllTools(asEmployer.client)).map((tool) => tool.name),
        ]),
      ];
      const committed = readdirSync(SNAPSHOT_DIR).filter((file) => /\.v\d+\.json$/.test(file));
      expect(toolSurfaceIndexDiff(committed, names)).toEqual({ orphans: [], missing: [] });
      // The wire surface and the source registry list the same tools — the
      // snapshots really cover every `productTools` entry.
      expect([...names].sort()).toEqual(productTools.map((tool) => tool.name).sort());
    } finally {
      await asCandidate.close();
      await asEmployer.close();
    }
  });

  it("the candidate-only census is EXACT, so the number both realm-union sweeps hold themselves to cannot rot", () => {
    // The two sweeps use this count as a minimum. Equality here forces
    // the count to change when we add or remove a candidate-only tool.
    expect(CANDIDATE_ONLY_TOOL_NAMES.length).toBe(CANDIDATE_ONLY_TOOL_COUNT);
    // And the derivation is non-trivial in both directions: an employer-face
    // tool must exist too, or "candidate-only" would just be "every tool".
    expect(CANDIDATE_ONLY_TOOL_NAMES.length).toBeLessThan(productTools.length);
  });

  it("omits delegation grant and revoke tools because only people can change delegation in the UI (ADR-0109)", () => {
    for (const name of registryNamesForBanSweep()) {
      expect(name, "delegation grant/revoke never enters the MCP surface").not.toMatch(/delegat/i);
    }
  });

  it("the registry carries no consent tool: the person's own screen has no per-company hand on the name, so neither does their agent (docs/product-canon.md §2)", () => {
    for (const name of registryNamesForBanSweep()) {
      expect(name, "no per-company consent verb enters the MCP surface").not.toMatch(/consent/i);
    }
  });

  it("the registry never reintroduces a retired employer-search, employer-outreach, employer-listing, pool-rule, terms-consultation or visit-measurement tool name (ADR-0134/0135/0139/0141/0246)", () => {
    // ADR-0134: employer-side candidate search is retired — employers meet
    // candidates only as per-job match results, pools, and the decision
    // queue. ADR-0135: employer-initiated active outreach is retired —
    // contact starts with the candidate, and the employer's move inside a
    // match is the interested verb (`express_interest`). ADR-0139: the two
    // candidate-list reads outside the three lists are retired — the
    // pool-wide open-to-work browse and the rising-talent read went with no
    // successor. ADR-0141: talent-pool auto rules are retired — pools are
    // the human's own shelf, and the rule-execution write went with the
    // lane. These thirteen names are
    // the four retired surfaces' wire vocabulary; re-registering any of them
    // starts with superseding the ADR, and this test is that discipline in
    // executable form (the consent-ban pattern). Assembled so the repo-wide
    // retired-vocabulary sweeps never match this guard itself (the
    // retired-tenant-vocab self-exclusion trick). Exact-name membership, so
    // the surviving reception/continuation tools (`reply_to_conversation`,
    // `get_conversation`, `list_conversations`, `propose_conversation_interview_slot`)
    // and the surviving pair reads (`list_person_interests`,
    // `list_job_interests`) are structurally unreachable by this ban.
    const CAND = "cand" + "idates";
    const SAVED = "saved" + "_search";
    const SCOUT = "sc" + "out";
    const OTW_PERSONS = "open_to_work" + "_persons";
    const RISING = "rising" + "_talent";
    const POOL_RULE = "talent_pool" + "_rule";
    const COUNTER = "counter" + "_request";
    // The person's switch over the in-house visit measurement (ADR-0246) left
    // with the measurement. The two entries go when a decision brings it back.
    const MEASUREMENT = "usage" + "_measurement";
    const RETIRED_TOOL_NAMES = new Set([
      `search_${CAND}`,
      `similar_${CAND}`,
      `list_${CAND}`,
      `create_${SAVED}`,
      `list_${SAVED}es`,
      `list_${SAVED}_arrivals`,
      `set_${SAVED}_notifications`,
      `send_${SCOUT}`,
      `get_${SCOUT}_quota`,
      `list_re${SCOUT}_${CAND}`,
      `list_${OTW_PERSONS}`,
      `list_${RISING}`,
      `apply_${POOL_RULE}`,
      `file_${COUNTER}`,
      `reoffer_${COUNTER}`,
      `decline_${COUNTER}`,
      `list_${COUNTER}s`,
      `get_${MEASUREMENT}`,
      `set_${MEASUREMENT}`,
    ]);
    // The names are assembled so this guard never matches itself — and so that
    // the repo-wide absence sweeps do not flag this file. A typo in the
    // fragments would make the ban pass forever, so pin them by code point
    // rather than by a searchable literal.
    expect(SCOUT).toBe(String.fromCharCode(115, 99, 111, 117, 116));
    expect(CAND).toBe(String.fromCharCode(99, 97, 110, 100, 105, 100, 97, 116, 101, 115));
    expect(SAVED).toBe(String.fromCharCode(115, 97, 118, 101, 100, 95, 115, 101, 97, 114, 99, 104));
    expect(OTW_PERSONS).toBe(
      String.fromCharCode(
        111,
        112,
        101,
        110,
        95,
        116,
        111,
        95,
        119,
        111,
        114,
        107,
        95,
        112,
        101,
        114,
        115,
        111,
        110,
        115,
      ),
    );
    expect(RISING).toBe(
      String.fromCharCode(114, 105, 115, 105, 110, 103, 95, 116, 97, 108, 101, 110, 116),
    );
    expect(POOL_RULE).toBe(
      String.fromCharCode(
        116,
        97,
        108,
        101,
        110,
        116,
        95,
        112,
        111,
        111,
        108,
        95,
        114,
        117,
        108,
        101,
      ),
    );
    expect(COUNTER).toBe(
      String.fromCharCode(99, 111, 117, 110, 116, 101, 114, 95, 114, 101, 113, 117, 101, 115, 116),
    );
    expect(MEASUREMENT).toBe(
      String.fromCharCode(
        ...[117, 115, 97, 103, 101, 95, 109, 101, 97, 115, 117, 114, 101, 109, 101, 110, 116],
      ),
    );
    expect(RETIRED_TOOL_NAMES.size).toBe(19);
    for (const name of registryNamesForBanSweep()) {
      expect(
        RETIRED_TOOL_NAMES.has(name),
        `${name} is a retired employer-search / employer-outreach / employer-listing / pool-rule / terms-consultation / visit-measurement tool name (ADR-0134/0135/0139/0141/0246)`,
      ).toBe(false);
    }
  });

  it("the index diff reads a tool's declared major: a file no tool claims and the old major's file are orphans, and a tool with no file and the new major are missing", () => {
    const majors = { bumped: 2 };
    expect(
      toolSurfaceIndexDiff(
        ["bumped.v1.json", "gone_tool.v1.json", "match.v1.json"],
        ["bumped", "match", "new_tool"],
        majors,
      ),
    ).toEqual({
      orphans: ["bumped.v1.json", "gone_tool.v1.json"],
      missing: ["bumped.v2.json", "new_tool.v1.json"],
    });
    expect(toolSurfaceIndexDiff(["bumped.v2.json"], ["bumped"], majors)).toEqual({
      orphans: [],
      missing: [],
    });
    // Undeclared tools stay at major 1.
    expect(contractFileOf("plain", majors)).toBe("plain.v1.json");
  });

  it("every declared major names a registered tool and is above 1 (a stale or idle declaration is a red)", () => {
    const registered = new Set(productTools.map((tool) => tool.name));
    for (const [name, major] of Object.entries(TOOL_CONTRACT_MAJORS)) {
      expect(registered.has(name), `${name} is registered`).toBe(true);
      expect(Number.isInteger(major) && major > 1, `${name} major ${major}`).toBe(true);
    }
  });
});

describe("search_occupations answers the meaning-based read's wire shape", () => {
  it("only the mark is optional alongside mode and hits, each hit exactly { id, name, exact }", () => {
    const contract = JSON.parse(
      readFileSync(join(SNAPSHOT_DIR, "search_occupations.v1.json"), "utf8"),
    ) as {
      outputSchema: {
        properties: Record<string, { items?: { properties: Record<string, unknown> } }>;
        required: string[];
      };
    };
    expect(Object.keys(contract.outputSchema.properties).sort()).toEqual([
      "hits",
      "mode",
      "otherPartyText",
    ]);
    expect([...contract.outputSchema.required].sort()).toEqual(["hits", "mode"]);
    expect(
      Object.keys(contract.outputSchema.properties.hits?.items?.properties ?? {}).sort(),
    ).toEqual(["exact", "id", "name"]);
  });
});

describe("contract descriptions promise only what exists", () => {
  it("no committed tool contract, nor the post-message input contract, carries the retired re-issue promise or a reserved message kind", () => {
    const files = readdirSync(SNAPSHOT_DIR).filter((file) => /\.v\d+\.json$/.test(file));
    // The walk set is pinned by identity so a sweep never passes over
    // nothing: one file per registered tool (the index test above keeps the
    // directory and the registry equal), and the four conversation contracts
    // named because both retired wordings lived there.
    expect(files.length).toBe(productTools.length);
    expect(files).toEqual(
      expect.arrayContaining([
        "get_conversation.v4.json",
        "get_employer_thread.v5.json",
        "reply_to_candidate.v2.json",
        "reply_to_conversation.v2.json",
      ]),
    );
    const documents = new Map<string, unknown>(
      files.map((file) => [file, JSON.parse(readFileSync(join(SNAPSHOT_DIR, file), "utf8"))]),
    );
    documents.set(
      "post-message-input.v2.schema.json",
      JSON.parse(readFileSync(POST_MESSAGE_INPUT_CONTRACT, "utf8")),
    );
    // The walker reaches the places the retired wording sat: the reply tools'
    // own description and their notificationsPublished output field carry the
    // narrowed wording, and the `origin` description reaches the nested message
    // schema of get_conversation and the seam's input contract alike.
    const reads = [...documents].flatMap(([file, document]) =>
      descriptionsOf(document).map(({ path, text }) => ({ file, path, text })),
    );
    const filesSaying = (wording: string) => [
      ...new Set(reads.filter(({ text }) => text.includes(wording)).map(({ file }) => file)),
    ];
    expect(filesSaying("may not have been notified")).toEqual(
      expect.arrayContaining(["reply_to_candidate.v2.json", "reply_to_conversation.v2.json"]),
    );
    expect(
      reads.filter(
        ({ file, path, text }) =>
          file === "reply_to_conversation.v2.json" &&
          text.includes("may not have been notified") &&
          path.startsWith("$.outputSchema."),
      ),
    ).toHaveLength(1);
    expect(filesSaying("Which hand wrote the message")).toEqual(
      expect.arrayContaining(["get_conversation.v4.json", "post-message-input.v2.schema.json"]),
    );
    expect(retiredWordingHits(documents)).toEqual([]);
  });

  it("the sweep fires on each retired wording, respelled or not, wherever a description sits (planted)", () => {
    const spellings = [
      "by an operator",
      "by the Operators",
      "by operators",
      "by any operator",
      "Stage2+",
      "Stage 2+",
      "counter_offer",
      "counter-offers",
      "counter offer",
      "hide when dismissed",
      "Hides the pair once dismissed",
    ];
    for (const wording of spellings) {
      const planted = {
        description: "One call = one message.",
        inputSchema: {
          properties: { kind: { description: `Message kind: "text". ${wording} arrives later.` } },
        },
        outputSchema: {
          properties: {
            rows: {
              items: {
                anyOf: [
                  { description: "the committed row stands" },
                  { description: `the delivery is re-issued ${wording}` },
                ],
              },
            },
          },
        },
      };
      expect(retiredWordingHits(new Map([["planted.v1.json", planted]]))).toEqual([
        `planted.v1.json $.inputSchema.properties.kind.description: ${wording}`,
        `planted.v1.json $.outputSchema.properties.rows.items.anyOf[1].description: ${wording}`,
      ]);
    }
    // The narrowed wording itself is not a hit, and a non-description string
    // carrying the wording (a title, an enum value) is not read as a promise.
    expect(
      retiredWordingHits(
        new Map([
          [
            "clean.v1.json",
            {
              title: "re-issued idempotently by an operator",
              description: "NEVER send it again; the counterpart may not have been notified.",
            },
          ],
        ]),
      ),
    ).toEqual([]);
  });
});
