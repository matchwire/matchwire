import type { CredentialRealm } from "@matchwire/db";
import { SUPPORTED_LOCALES, type ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ResolvedViewer } from "./auth";
import { createMcpServer } from "./server";
import { PRESUMES_AN_ORGANIZATION } from "./testing/organization-words";
import { renderDegradation, renderToolError } from "./tool-text";
import { productTools } from "./tools";

/**
 * A description that names a tool the reader cannot call is a wrong door: a
 * candidate credential calling an employer-only name gets the answer a name
 * that never existed gets (ADR-0171), so the guidance sent the agent down a
 * corridor with no room at the end. `list_jobs_in_frame`'s `jobId` said "read
 * the full posting with get_job_posting" for two months while that tool was
 * employer-only, and nothing red said so.
 *
 * This sweep reads the WIRE — every string `tools/list` serves on each realm
 * face, `.describe()` text included — and for every tool T serving face r,
 * every registered name N that T's surface mentions must itself serve r —
 * UNLESS the ledger below carries the pair. The ledger is the only place a
 * human reading of the sentence is allowed to live, in one of two kinds: a
 * both-faced tool whose sentence hands the name to the face it serves ("as
 * the person", "an organization's own"), or any tool whose sentence names the
 * OTHER party's move (the person answers with answer_proposal) rather than a
 * door for its reader. The machine cannot tell either reading from a wrong
 * door — that is the review's reading, recorded per row as `why`.
 *
 * Two things keep the ledger from rotting. Each row is pinned alive (the
 * mention still occurs on the wire; a row whose name vanished is red), and the
 * sweep with NO ledger is pinned to enumerate exactly today's crossings — a
 * `toEqual([])` over the ledgered sweep alone would pass over a sweep that
 * found nothing at all.
 *
 * The refusal catalog (`tool-text.ts`) is not discovery, but the sentences
 * rendered below can name a tool to use instead: some reach both faces and
 * choose their wording by `face`, and those of `recommend_jobs` reach the
 * candidate alone. The same name-picking pins them below. The rest
 * of the catalog is out of scope here (an ICU reader is another instrument).
 */

// Same DB-free module mocks as server.test.ts — the surface must enumerate in
// the unit lane without a configured database.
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
  SAVED_SEARCH_LIMIT: 50,
  // Referenced at module-evaluation time by the report tools' jobIds input.
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

const viewer: ViewerContext = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "employer" };

// The sweep covers the FULL core registry under the lane's community pin: no
// bundle adds to the wire (the tool-surface census posture).

const FACES = ["candidate", "employer"] as const satisfies readonly CredentialRealm[];
type Face = (typeof FACES)[number];

type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

async function listAllTools(realm: Face): Promise<ListedTool[]> {
  const server = createMcpServer({ ...resolved, realm });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const tools: ListedTool[] = [];
    let cursor: string | undefined;
    do {
      // This sweep reads discovery text, never tool results. Keep wire validation
      // without listTools() eagerly compiling every output validator for later calls.
      const page = await client.request({
        method: "tools/list",
        ...(cursor === undefined ? {} : { params: { cursor } }),
      });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return tools;
  } finally {
    await client.close();
    await server.close();
  }
}

/**
 * The wire surface, read once: each tool's serialized `tools/list` entry (the
 * SDK's JSON Schema rendering carries the `.describe()` text a plain
 * stringify of the registry entry drops — measured in `discovery-language`),
 * and the faces each name is served on.
 */
interface WireSurface {
  text: ReadonlyMap<string, string>;
  faces: ReadonlyMap<string, ReadonlySet<Face>>;
  /** What the candidate face reads about each tool it lists: title, description and the input's descriptions. */
  candidateInputText: ReadonlyMap<string, string>;
}

let surface: WireSurface;

beforeAll(async () => {
  const text = new Map<string, string>();
  const faces = new Map<string, Set<Face>>();
  const candidateInputText = new Map<string, string>();
  for (const face of FACES) {
    for (const tool of await listAllTools(face)) {
      if (face === "candidate") {
        candidateInputText.set(
          tool.name,
          JSON.stringify({
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema,
          }),
        );
      }
      text.set(
        tool.name,
        JSON.stringify({
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
        }),
      );
      faces.set(tool.name, (faces.get(tool.name) ?? new Set()).add(face));
    }
  }
  surface = { text, faces, candidateInputText };
});

/**
 * A registered name occurring as a whole token: tool names are `[a-z_]+`, so
 * the boundary is "no identifier character on either side" — `get_job_posting`
 * does not occur in `list_job_postings`, and `match` does not occur in
 * `matching`. `search` and `match` ARE registered names and also English
 * words; the prose hits they produce never cross, since both serve both
 * faces — the sweep is over crossings, not mentions.
 */
function mentionPattern(name: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`);
}

function mentionedNames(text: string, registry: Iterable<string>, self?: string): string[] {
  const found: string[] = [];
  for (const name of registry) {
    if (name !== self && mentionPattern(name).test(text)) found.push(name);
  }
  return found.sort();
}

interface Crossing {
  tool: string;
  mentions: string;
  /** The face the tool serves and the mentioned name does not. */
  face: Face;
}

const key = ({ tool, mentions, face }: Crossing) => `${tool} → ${mentions} [${face}]`;

/**
 * Every (tool, mentioned name, face) where the tool is served on `face` and
 * the name is not — minus the ledgered pairs.
 */
function crossings({ text, faces }: WireSurface, ledger: readonly Crossing[]): string[] {
  const ledgered = new Set(ledger.map(key));
  const found: string[] = [];
  for (const [tool, wire] of text) {
    const toolFaces = faces.get(tool) ?? new Set<Face>();
    for (const mentions of mentionedNames(wire, faces.keys(), tool)) {
      const mentionFaces = faces.get(mentions) ?? new Set<Face>();
      for (const face of toolFaces) {
        if (mentionFaces.has(face)) continue;
        const entry = key({ tool, mentions, face });
        if (!ledgered.has(entry)) found.push(entry);
      }
    }
  }
  return found.sort();
}

/**
 * A ledgered crossing is one of two readings, and the reading is the row's
 * `kind`:
 *
 * - `split`: a BOTH-faced tool whose sentence hands the name to the face it
 *   serves: the sentence opens with "On a person's connection" or "On a
 *   company's connection". Only a both-faced tool can be
 *   read this way — the assertion below holds every `split` row to it.
 * - `counterpart`: the sentence names what the OTHER party does with the
 *   thing being read or written (the person answers the company's terms with
 *   `answer_proposal`), never a door the reader is told to open. A one-faced
 *   tool that names the other face's tool is admissible only as this.
 *
 * `face` is the face the tool serves and the name does not — the face the
 * sentence has to exclude in words. `why` is what the sentence says that does
 * it: the review's material, not the sweep's judgement.
 */
interface LedgerRow extends Crossing {
  kind: "split" | "counterpart";
  why: string;
}

const TWO_FACED_MENTIONS: readonly LedgerRow[] = [
  {
    tool: "match",
    mentions: "list_job_pipelines",
    face: "candidate",
    kind: "split",
    why: "Only a company supplies a job ID to match candidates.",
  },
  {
    tool: "annotate_interest",
    mentions: "get_patrol_digest",
    face: "employer",
    kind: "split",
    why: "The job ID guidance gives each side a separate read.",
  },
  {
    tool: "annotate_interest",
    mentions: "list_jobs_in_frame",
    face: "employer",
    kind: "split",
    why: "The job ID guidance gives each side a separate read.",
  },
  {
    tool: "annotate_interest",
    mentions: "list_job_pipelines",
    face: "candidate",
    kind: "split",
    why: "The job ID guidance gives each side a separate read.",
  },
  {
    tool: "express_interest",
    mentions: "list_jobs_in_frame",
    face: "employer",
    kind: "split",
    why: "The job ID guidance gives each side a separate read.",
  },
  {
    tool: "express_interest",
    mentions: "list_job_pipelines",
    face: "candidate",
    kind: "split",
    why: "The job ID guidance gives each side a separate read.",
  },
  // The shared personToken field of the two interest writes: the employer arm
  // requires it, and the employer's own interest list carries it.
  {
    tool: "annotate_interest",
    mentions: "list_job_interests",
    face: "candidate",
    kind: "split",
    why: '"On a company\'s connection" opens the sentence on the required personToken',
  },
  {
    tool: "express_interest",
    mentions: "list_job_interests",
    face: "candidate",
    kind: "split",
    why: '"On a company\'s connection" opens the sentence on the required personToken',
  },
  {
    tool: "annotate_interest",
    mentions: "list_proposal_options",
    face: "candidate",
    kind: "split",
    why: "Only a company connection is directed to check the job proposal's status.",
  },
  {
    tool: "express_interest",
    mentions: "list_proposal_options",
    face: "candidate",
    kind: "split",
    why: "Only a company connection is directed to check the job proposal's status.",
  },
  // The market search points the person at the saved frame's listing.
  {
    tool: "search_job_postings",
    mentions: "list_jobs_in_frame",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence on the saved conditions',
  },
  {
    tool: "search_occupations",
    mentions: "save_conditions",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence',
  },
  {
    tool: "search_occupations",
    mentions: "create_job_posting",
    face: "candidate",
    kind: "split",
    why: '"On a company\'s connection" opens the sentence',
  },
  {
    tool: "search_occupations",
    mentions: "update_job_posting",
    face: "candidate",
    kind: "split",
    why: '"On a company\'s connection" opens the sentence',
  },
  // express_interest's own body: the note is the candidate's (person_to_job ×
  // interested only), the card is the person's, the proposal is the employer's.
  {
    tool: "express_interest",
    mentions: "get_patrol_digest",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence on the note',
  },
  {
    tool: "express_interest",
    mentions: "get_interest_note_draft",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence on the note, in the description and in the note field',
  },
  {
    tool: "express_interest",
    mentions: "pass_match_card",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence, in the description and in the kind field',
  },
  {
    tool: "express_interest",
    mentions: "propose_jobs",
    face: "candidate",
    kind: "split",
    why: '"On a company\'s connection" opens the sentence, in the description and in the kind field',
  },
  {
    tool: "express_interest",
    mentions: "transition_candidacy",
    face: "candidate",
    kind: "split",
    why: '"On a company\'s connection" opens the sentence on the pass after mutual interest',
  },
  {
    tool: "express_interest",
    mentions: "answer_proposal",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence',
  },
  {
    tool: "express_interest",
    mentions: "get_disclosure_policies",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence on the disclosure reads',
  },
  {
    tool: "express_interest",
    mentions: "get_disclosure_ledger",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence on the disclosure reads',
  },
  {
    tool: "express_interest",
    mentions: "list_material_disclosures",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence on the disclosure reads',
  },
  // The notification feed: one sentence per face, naming that face's reads.
  {
    tool: "list_notification_deliveries",
    mentions: "get_pipeline_candidacy",
    face: "candidate",
    kind: "split",
    why: '"On a company\'s connection" opens the sentence',
  },
  {
    tool: "list_notification_deliveries",
    mentions: "get_employer_thread",
    face: "candidate",
    kind: "split",
    why: '"On a company\'s connection" opens the sentence',
  },
  {
    tool: "list_notification_deliveries",
    mentions: "get_job_posting",
    face: "candidate",
    kind: "split",
    why: '"On a company\'s connection" opens the sentence',
  },
  {
    tool: "list_notification_deliveries",
    mentions: "get_published_job_posting",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence',
  },
  {
    tool: "list_notification_deliveries",
    mentions: "get_conversation",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence',
  },
  {
    tool: "list_notification_deliveries",
    mentions: "get_selection",
    face: "employer",
    kind: "split",
    why: '"On a person\'s connection" opens the sentence',
  },
];

describe("no description names a tool its own reader cannot call", () => {
  it("reads the whole registry on both faces", () => {
    expect([...surface.text.keys()].sort()).toEqual(productTools.map((tool) => tool.name).sort());
    for (const face of FACES) {
      expect([...surface.faces.values()].some((faces) => faces.has(face))).toBe(true);
    }
  });

  it("with no ledger, enumerates exactly today's crossings (the population the ledger answers for)", () => {
    // The ledger's own keys, so the ledgered sweep's empty answer below means
    // "every crossing is read", never "nothing was found".
    expect(crossings(surface, [])).toEqual(TWO_FACED_MENTIONS.map(key).sort());
  });

  it("with the ledger, leaves no crossing unread", () => {
    expect(crossings(surface, TWO_FACED_MENTIONS)).toEqual([]);
  });

  it.each(TWO_FACED_MENTIONS.map((row) => [key(row), row] as const))(
    "ledger row %s names a one-faced tool the row's face cannot call, a split row from a both-faced tool, and the mention is still on the wire",
    (_label, row) => {
      if (row.kind === "split") {
        expect([...(surface.faces.get(row.tool) ?? [])].sort()).toEqual([...FACES]);
      }
      expect([...(surface.faces.get(row.tool) ?? [])]).toContain(row.face);
      expect([...(surface.faces.get(row.mentions) ?? [])]).toEqual(
        FACES.filter((face) => face !== row.face),
      );
      expect(mentionedNames(surface.text.get(row.tool) ?? "", [row.mentions])).toEqual([
        row.mentions,
      ]);
      expect(row.why.trim()).not.toBe("");
    },
  );

  it("the ledger carries no duplicate row", () => {
    const keys = TWO_FACED_MENTIONS.map(key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

/**
 * The catalog sentences that name a tool to use instead, rendered for the face
 * that reads them: a sentence names no tool outside that face's listing, and
 * each names one it can call, except the two that send a person to no other
 * tool: the direction refusal's remedy is another argument of the same call,
 * and a card that no longer stands has none.
 */
const NAMES_NO_TOOL_TO_A_PERSON: ReadonlySet<string> = new Set([
  "kind_direction_mismatch",
  "no_open_card",
]);

describe("a refusal sentence names only tools that the face reading it can call", () => {
  const listedOn = (face: Face): string[] =>
    [...surface.faces].filter(([, faces]) => faces.has(face)).map(([name]) => name);

  const sentences = (
    locale: (typeof SUPPORTED_LOCALES)[number],
    face: Face,
  ): Record<string, string> => ({
    search_unavailable: renderToolError(
      locale,
      { code: "refused", reason: "query_embedding_unavailable" },
      {
        toolName: "search_job_postings",
        display: { key: "search_unavailable", values: { surface: "jobs" } },
        face,
      },
    ),
    kind_direction_mismatch: renderToolError(
      locale,
      { code: "refused", reason: "kind_direction_mismatch" },
      { toolName: "express_interest", face },
    ),
    no_open_card: renderToolError(
      locale,
      { code: "refused", reason: "no_open_card" },
      { toolName: face === "candidate" ? "pass_match_card" : "pass_matched_candidate", face },
    ),
    ...(face === "candidate" && {
      recommend_jobs_index_pending: renderDegradation(locale, "recommend_jobs_index_pending"),
      recommend_jobs_precompute_pending: renderDegradation(
        locale,
        "recommend_jobs_precompute_pending",
      ),
    }),
  });

  it.each(SUPPORTED_LOCALES.flatMap((locale) => FACES.map((face) => [locale, face] as const)))(
    "%s, %s face",
    (locale, face) => {
      for (const [label, sentence] of Object.entries(sentences(locale, face))) {
        const names = mentionedNames(sentence, surface.faces.keys());
        expect(
          names.filter((name) => !listedOn(face).includes(name)),
          `${locale}/${face}/${label} names no tool this face cannot call: ${sentence}`,
        ).toEqual([]);
        if (face === "candidate" && NAMES_NO_TOOL_TO_A_PERSON.has(label)) continue;
        expect(names, `${locale}/${face}/${label} names a tool: ${sentence}`).not.toEqual([]);
      }
    },
  );
});

/**
 * A candidate belongs to no organization (ADR-0070): what the candidate face
 * reads about a tool and its input never speaks as if the caller had one. The
 * output's descriptions are not read here: an organization there is the row's
 * counterpart, never the caller's.
 */
describe("no description the candidate face reads presumes the caller's organization", () => {
  it("reads every tool the candidate face lists", () => {
    expect([...surface.candidateInputText.keys()].sort()).toEqual(
      [...surface.faces]
        .filter(([, faces]) => faces.has("candidate"))
        .map(([name]) => name)
        .sort(),
    );
  });

  it.each(PRESUMES_AN_ORGANIZATION.en)("no tool's title, description or input says %s", (words) => {
    const saying = [...surface.candidateInputText]
      .filter(([, text]) => text.toLowerCase().includes(words))
      .map(([name]) => name);
    expect(saying).toEqual([]);
  });
});
