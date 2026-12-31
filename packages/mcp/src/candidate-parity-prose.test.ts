import { CANDIDATE_DECISION_KINDS, type CandidateDecisionKind } from "@matchwire/schema";
import type { ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedViewer } from "./auth";
import { PATROL_ANSWERING_TOOLS } from "./patrol-tools";
import { createMcpServer } from "./server";
import { productTools } from "./tools";

/**
 * The candidate-parity guard over the three surfaces a candidate's own AI reads
 * besides the persona text: the prompt bodies (which the prompt contracts
 * deliberately do not freeze), every tool's title and description, and the
 * `get_patrol_digest` output schema. `docs/product-canon.md` §2 and §5: the
 * person's AI answers everything on the decisions page AS the person, with the
 * same meaning as their own screen, and a write is decided by the connection's
 * scopes alone. The retired
 * decision-frame vocabulary below said the opposite, so none of it may return.
 *
 * Kept apart from `forbidden-words.test.ts` on purpose: that list guards the
 * no-watching / no-push / no-auto promise, this one guards the decision frame,
 * and each banned-token list is audited on its own.
 */
const RETIRED_DECISION_FRAME_PHRASES = [
  "matchwire home",
  "only i decide",
  "only they decide",
  "only the person can decide",
  "ask first",
  "ask me before",
  "their home",
  "approv",
] as const;

const retiredPhrasesIn = (text: string) =>
  RETIRED_DECISION_FRAME_PHRASES.filter((phrase) => text.toLowerCase().includes(phrase));

/**
 * The tool that answers each open decision kind as the person — the table the
 * `kind` describe of `get_patrol_digest` carries, pinned by identity against
 * `productTools` so the next rename wave reddens this file together with the
 * contract snapshot.
 */
const KIND_ANSWERING_TOOLS: Record<CandidateDecisionKind, readonly string[]> = {
  proposal: ["get_proposal", "answer_proposal"],
  agreement: ["get_agreement", "answer_agreement"],
  slot: ["respond_interview_slot"],
  continue: ["record_interview_intent"],
  material: ["share_material", "decline_material_request"],
  frame: ["save_conditions", "express_interest", "dismiss_frame_consultation"],
  fact: ["list_candidate_suggestions", "update_candidate_profile", "dismiss_suggestion"],
  // The match card (ADR-0235 §2): interest through the one interest verb
  // settles it, the pass is the card's own verb.
  match: ["express_interest", "pass_match_card"],
};

// Same DB-free module mocks as forbidden-words.test.ts — the surface must
// enumerate in the unit lane without a configured database.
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
// The candidate face: get_patrol_digest is candidate-only (the surface is
// realm-split), and the prompt menu is served on this face only (ADR-0171).
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "candidate" };

async function connectedClient() {
  const server = createMcpServer(resolved);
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

async function promptBodies(client: Client): Promise<Map<string, string>> {
  const { prompts } = await client.listPrompts();
  expect(prompts.length).toBe(3);
  const bodies = new Map<string, string>();
  for (const prompt of prompts) {
    const result = await client.getPrompt({ name: prompt.name, arguments: {} });
    bodies.set(
      prompt.name,
      result.messages
        .map((message) => (message.content.type === "text" ? message.content.text : ""))
        .join("\n"),
    );
  }
  return bodies;
}

/** Aggregate every `tools/list` page — the wire surface is paginated. */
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

const toolNamed = (name: string) => productTools.find((tool) => tool.name === name);
const toolNames = new Set(productTools.map((tool) => tool.name));

/** The names on this connection's own `tools/list` — the face the prompt menu is served on. */
async function servedToolNames(client: Client): Promise<Set<string>> {
  return new Set((await listAllTools(client)).map((tool) => tool.name));
}

/**
 * Every registry name a text spells, read off `productTools` so no table of
 * names is kept by hand. `_` is a word character, so `list_jobs` is not found
 * inside `list_jobs_in_frame`. Two names are also plain English words (`match`,
 * `search`): prose that uses one counts as naming the tool. A name the registry
 * no longer has is not found here — the per-prompt lists below pin those.
 */
const toolNamesSpelledIn = (text: string) =>
  [...toolNames].filter((name) => new RegExp(`\\b${name}\\b`).test(text));

/** The `kind` describe of `get_patrol_digest`'s open items, read off the wire shape. */
async function patrolKindDescribe(client: Client): Promise<string> {
  const tools = await listAllTools(client);
  const patrol = tools.find((tool) => tool.name === "get_patrol_digest");
  expect(patrol).toBeDefined();
  const schema = patrol?.outputSchema as
    | {
        properties?: {
          needs_person?: {
            properties?: {
              entries?: { items?: { properties?: { kind?: { description?: string } } } };
            };
          };
        };
      }
    | undefined;
  const describe =
    schema?.properties?.needs_person?.properties?.entries?.items?.properties?.kind?.description;
  expect(typeof describe, "needs_person.entries[].kind carries a describe").toBe("string");
  return describe ?? "";
}

describe("the retired decision-frame vocabulary is absent", () => {
  it("from every prompt body", async () => {
    const { client, close } = await connectedClient();
    try {
      for (const [name, body] of await promptBodies(client)) {
        expect(retiredPhrasesIn(body), `prompt ${name} body`).toEqual([]);
      }
    } finally {
      await close();
    }
  });

  it("from every tool title and description", () => {
    const offenders = productTools
      .filter((tool) => retiredPhrasesIn(`${tool.title} ${tool.description}`).length > 0)
      .map((tool) => `${tool.name}: ${retiredPhrasesIn(`${tool.title} ${tool.description}`)}`);
    expect(offenders).toEqual([]);
  });

  it("from the needs_person bundle of get_patrol_digest, describe included", async () => {
    const { client, close } = await connectedClient();
    try {
      const tools = await listAllTools(client);
      const patrol = tools.find((tool) => tool.name === "get_patrol_digest");
      expect(patrol).toBeDefined();
      const needsPerson = JSON.stringify(
        (patrol?.outputSchema as { properties?: { needs_person?: unknown } } | undefined)
          ?.properties?.needs_person,
      );
      expect(needsPerson.length).toBeGreaterThan(0);
      expect(retiredPhrasesIn(needsPerson)).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe("the surfaces name the tool that answers as the person", () => {
  it("the kind describe of get_patrol_digest names each kind's answering tool, and every one exists", async () => {
    const { client, close } = await connectedClient();
    try {
      const describe = await patrolKindDescribe(client);
      const served = await servedToolNames(client);
      expect(Object.keys(KIND_ANSWERING_TOOLS).sort()).toEqual(
        [...CANDIDATE_DECISION_KINDS].sort(),
      );
      for (const kind of CANDIDATE_DECISION_KINDS) {
        // The kind's OWN clause — a tool name in another kind's clause must not satisfy this one.
        const clause = new RegExp(`\\b${kind} \\(([^)]*)\\)`).exec(describe)?.[1];
        expect(clause, `kind describe carries a clause for ${kind}`).toBeDefined();
        // The tools each open item names in `answerWith` are held to the same two things as
        // the reads beside them: the face lists the tool, and the kind's clause says what
        // its answer means.
        for (const name of new Set([
          ...KIND_ANSWERING_TOOLS[kind],
          ...PATROL_ANSWERING_TOOLS[kind],
        ])) {
          expect(toolNames.has(name), `${name} (answers ${kind}) is a registered tool`).toBe(true);
          expect(served.has(name), `${name} (answers ${kind}) is on the candidate listing`).toBe(
            true,
          );
          expect(clause, `the ${kind} clause names ${name}`).toContain(name);
        }
      }
    } finally {
      await close();
    }
  });

  it("the names answerWith may hold on the wire are the names of the table, no more and no fewer", async () => {
    const { client, close } = await connectedClient();
    try {
      const patrol = (await listAllTools(client)).find((tool) => tool.name === "get_patrol_digest");
      const schema = patrol?.outputSchema as
        | {
            properties?: Record<
              string,
              {
                properties?: {
                  entries?: {
                    items?: { properties?: { answerWith?: { items?: { enum?: string[] } } } };
                  };
                };
              }
            >;
          }
        | undefined;
      const inTable = [...new Set(Object.values(PATROL_ANSWERING_TOOLS).flat())].sort();
      for (const bundle of ["needs_person", "within_your_permissions"]) {
        const names =
          schema?.properties?.[bundle]?.properties?.entries?.items?.properties?.answerWith?.items
            ?.enum;
        expect([...(names ?? [])].sort(), `${bundle}.entries[].answerWith`).toEqual(inTable);
      }
    } finally {
      await close();
    }
  });

  /**
   * The menu is served on the candidate face only (ADR-0171), and a prompt
   * that names a tool the same connection does not list sends the person's AI
   * to a name that is not there. Read from all three: menu entry and body.
   */
  it("every tool a prompt names, menu entry included, is on the tools/list of the face the menu is served on", async () => {
    const { client, close } = await connectedClient();
    try {
      const served = await servedToolNames(client);
      const bodies = await promptBodies(client);
      expect([...bodies.keys()].sort()).toEqual([
        "current-status",
        "getting-started",
        "update-my-profile",
      ]);
      // The menu entry a client shows is read with the body it sends.
      const { prompts } = await client.listPrompts();
      for (const [name, body] of bodies) {
        expect(toolNamesSpelledIn(body).length, `prompt ${name} names a tool`).toBeGreaterThan(0);
        const entry = prompts.find((prompt) => prompt.name === name);
        const spelled = toolNamesSpelledIn(
          `${entry?.title ?? ""}\n${entry?.description ?? ""}\n${body}`,
        );
        expect(
          spelled.filter((tool) => !served.has(tool)),
          `prompt ${name} names tools this face does not list`,
        ).toEqual([]);
      }
    } finally {
      await close();
    }
  });

  it("getting-started says how far the first turn reaches and what decides a write", async () => {
    const { client, close } = await connectedClient();
    try {
      const body = (await promptBodies(client)).get("getting-started") ?? "";
      const served = await servedToolNames(client);
      expect(body).toContain("insufficient_scope");
      expect(body).toContain("respond_interview_slot");
      expect(body).toContain("list_person_interests");
      expect(body).toContain("read only");
      // `dismissed` unstars; the prompt never promises a hidden job.
      expect(body).not.toContain("hide a job");
      // Every tool the body names as a move is on this connection's own list — a rename or a
      // realm change reddens here, not in a client.
      for (const name of [
        "annotate_interest",
        "express_interest",
        "reply_to_conversation",
        "request_proposal",
        "respond_interview_slot",
        "record_interview_intent",
        "share_material",
        "decline_material_request",
        "update_candidate_profile",
        "save_conditions",
        "list_person_interests",
      ]) {
        expect(served.has(name), `${name} named by getting-started is served on this face`).toBe(
          true,
        );
      }
    } finally {
      await close();
    }
  });

  it("current-status stays read-only for the turn and names the tool that answers later", async () => {
    const { client, close } = await connectedClient();
    try {
      const body = (await promptBodies(client)).get("current-status") ?? "";
      const served = await servedToolNames(client);
      expect(body).toContain("read-only");
      expect(body).toContain("respond_interview_slot");
      for (const name of [
        "respond_interview_slot",
        "express_interest",
        "reply_to_conversation",
        "share_material",
        "decline_material_request",
      ]) {
        expect(served.has(name), `${name} named by current-status is served on this face`).toBe(
          true,
        );
      }
    } finally {
      await close();
    }
  });

  it("the record-opening gate on the material arm is retired from every description that named it", () => {
    // `already open` alone is NOT banned: list_material_requests legitimately
    // says "delegation = a material was already open to the asker" of the
    // filing-time read, which stays true.
    const retiredGatePatterns = [
      /beyond_disclosure/,
      /record (already|must already) open/i,
      /already open(s|ed) (it|that)/i,
      /passes only (if|when|where)/i,
      /open defaults?/i,
      /standing frame|approv/i,
      /refuses without writing/i,
    ];
    for (const name of [
      "share_material",
      "list_material_requests",
      "list_materials",
      "register_material",
    ]) {
      const description = toolNamed(name)?.description ?? "";
      expect(description, `${name} has a description`).not.toBe("");
      for (const pattern of retiredGatePatterns) {
        expect(description, `${name} names the retired gate: ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("share_material answers a name or contact ask with subject, and the screen-only wording is retired", () => {
    const description = toolNamed("share_material")?.description ?? "";
    expect(description).toContain("subject");
    expect(description).toContain("subject_mismatch");
    expect(description).toContain("contact_not_registered");
    // Case-blind and spelling-tolerant: the retired claim must not return
    // under a re-wording ("always beyond", "not by any tool"). The page itself
    // may be named — the verb IS the same act as the person's own decisions
    // page — so the pin is on the claim that the page alone answers.
    // The pin's coverage is exactly this list (a banned-token list is audited
    // by spelling, never complete): a re-wording outside it is residue.
    expect(description).not.toMatch(/always beyond/i);
    expect(description).not.toMatch(/\bby no tool\b|\bnot by any tool\b|\bno tool\b/i);
    expect(description).not.toMatch(/not (by|through) (this|any) (tool|verb)/i);
    expect(description).not.toMatch(/only (from|on|by|via|through) (the person's|their) own/i);
    expect(description).not.toMatch(/(page|screen) (alone|only)\b/i);
    expect(toolNamed("get_disclosure_ledger")?.description ?? "").toContain("share_material");
  });

  it("the frame clause of get_patrol_digest names dismiss_frame_consultation as the set-aside exit, never the person's own page", async () => {
    const { client, close } = await connectedClient();
    try {
      const describe = await patrolKindDescribe(client);
      const clause = /\bframe \(([^)]*)\)/.exec(describe)?.[1];
      expect(clause).toBeDefined();
      expect(clause).toContain("dismiss_frame_consultation");
      // The wording that sent the set-aside exit to the person's own screen
      // retired with the verb's arrival; the pin is by spelling, at the same
      // width as the share_material verb's own-page pins above.
      expect(clause).not.toMatch(/own (decisions )?(page|screen)/i);
      expect(clause).not.toMatch(/(page|screen) (alone|only|for now|today)/i);
      expect(clause).not.toMatch(/only (on|by|in) (the person's|their) own/i);
      expect(clause).not.toMatch(/\btoday\b/i);
    } finally {
      await close();
    }
  });

  it("the material clause of get_patrol_digest names share_material with subject for the name and contact asks, never the person's own page", async () => {
    const { client, close } = await connectedClient();
    try {
      const describe = await patrolKindDescribe(client);
      const clause = /\bmaterial \(([^)]*)\)/.exec(describe)?.[1];
      expect(clause).toBeDefined();
      expect(clause).toContain("share_material");
      expect(clause).toContain("decline_material_request");
      expect(clause).toContain("subject");
      expect(clause).not.toMatch(/own (decisions )?page/i);
    } finally {
      await close();
    }
  });

  it("respond_interview_slot no longer names the retired lead-time acceptance gate, and still names its judgement material", () => {
    const description = toolNamed("respond_interview_slot")?.description ?? "";
    expect(description).not.toBe("");
    const retiredGatePatterns = [
      /lead[- _]time/i,
      /lead_time_boundary/,
      /only the person can accept/i,
      /in their own UI/i,
      /details\.boundary/,
    ];
    for (const pattern of retiredGatePatterns) {
      expect(description, `respond_interview_slot names the retired gate: ${pattern}`).not.toMatch(
        pattern,
      );
    }
    expect(description).toContain("list_availability");
    expect(description).toContain("verify the person's intent");
    expect(description).toContain("The latest response wins");
    // The positive half: a re-wording of the refusal that dodges every
    // spelling above still has to drop this clause to say the opposite.
    expect(description).toContain("with the same meaning as that screen");
  });

  it("list_availability never names the short-notice period as a gate", () => {
    const description = toolNamed("list_availability")?.description ?? "";
    expect(description).not.toBe("");
    const retiredGatePatterns = [
      /lead_time_boundary/,
      /only the person can accept/i,
      /in their own UI/i,
    ];
    for (const pattern of retiredGatePatterns) {
      expect(description, `list_availability names the retired gate: ${pattern}`).not.toMatch(
        pattern,
      );
    }
  });

  it("set_person_interview_lead_time never names the retired acceptance gate", () => {
    const description = toolNamed("set_person_interview_lead_time")?.description ?? "";
    expect(description).not.toBe("");
    const retiredGatePatterns = [
      /lead_time_boundary/,
      /only the person can accept/i,
      /in their own UI/i,
    ];
    for (const pattern of retiredGatePatterns) {
      expect(
        description,
        `set_person_interview_lead_time names the retired gate: ${pattern}`,
      ).not.toMatch(pattern);
    }
  });
});
