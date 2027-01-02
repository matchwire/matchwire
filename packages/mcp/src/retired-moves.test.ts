import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type AnyToolDefinition, toolServesRealm } from "./tool";
import { productTools } from "./tools";

/**
 * Moves that a decision took away from an agent, read from what a registered
 * tool DECLARES — its realm, kind, scope, input keys and output keys — so a
 * move that returns under another tool name fails here. A name appears only to
 * list who is admitted. The retired names themselves are held by
 * `tool-surface.test.ts` and the `retired-*-vocab` sweeps.
 *
 * The rules read keys, not intent. A new tool that fails one without making the
 * retired move joins that rule's list with the reason beside it. A tool that
 * does make the move reverses the decision that the failure names. Each test
 * goes in the pull request that supersedes the ADR or the canon section it
 * cites.
 */

/** Every property name in a JSON Schema document, at any depth. */
function keysOf(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) keysOf(item, found);
  } else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "properties" && value !== null && typeof value === "object") {
        for (const property of Object.keys(value)) found.add(property);
      }
      keysOf(value, found);
    }
  }
  return found;
}

const jsonSchema = (shape: z.ZodRawShape, io: "input" | "output") =>
  z.toJSONSchema(z.object(shape), { io, unrepresentable: "any" });

interface Move {
  tool: AnyToolDefinition;
  /** The call's own arguments, and those it cannot leave out. */
  arguments: string[];
  required: string[];
  /** Every key the input or the output carries, however deeply nested. */
  inputKeys: string[];
  outputKeys: string[];
}

const moves: Move[] = productTools.map((tool) => {
  const input = jsonSchema(tool.inputSchema, "input");
  return {
    tool,
    arguments: Object.keys(input.properties ?? {}),
    required: input.required ?? [],
    inputKeys: [...keysOf(input)],
    outputKeys: [...keysOf(jsonSchema(tool.outputSchema, "output"))],
  };
});

const employer = (kind: "read" | "write", scope?: string) =>
  moves.filter(
    ({ tool }) =>
      toolServesRealm(tool, "employer") &&
      tool.kind === kind &&
      (scope === undefined || tool.scope === scope),
  );
const candidateWrites = moves.filter(
  ({ tool }) => toolServesRealm(tool, "candidate") && tool.kind === "write",
);

/** The people a tool names: `personId`, `candidatePersonId`, `personTokens`, … */
const PERSON_KEY = /(person|people|candidate|member)(id|token)s?$/i;
/** The person the call acts as, never the one it acts on. */
const ACTING_PERSON = ["actorPersonId", "viewerPersonId", "requesterPersonId", "senderPersonId"];
/** What already stands between the organization and a person. */
const REFERENCE =
  /^(jobIds?|poolId|threadId|conversationId|candidacyId|requestId|personId|personToken)$/;
const PAGING = ["limit", "cursor", "status", "direction"];

/** The names of `population` that break a rule; an empty population would pass over nothing. */
function breaking(population: readonly Move[], breaks: (move: Move) => boolean): string[] {
  expect(population.length, "the rule reads at least one tool").toBeGreaterThan(0);
  return population
    .filter(breaks)
    .map(({ tool }) => tool.name)
    .sort();
}

/** Optional fields may form one required choice. Exercise the tool's real validation. */
function requiresOneCandidate({ tool, inputKeys }: Move): boolean {
  const names = inputKeys
    .filter((key) => PERSON_KEY.test(key) && !ACTING_PERSON.includes(key))
    .sort();
  if (names.join(",") !== "personId,personToken") return false;
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const parse = (target: Record<string, unknown>) => {
    const input = z
      .object(tool.inputSchema)
      .parse({ ...("poolId" in tool.inputSchema ? { poolId: id } : {}), ...target });
    return tool.refineInput?.(input) ?? input;
  };
  expect(parse({ personId: id })).toMatchObject({ personId: id });
  expect(parse({ personToken: id })).toMatchObject({ personToken: id });
  expect(() => parse({})).toThrow(z.ZodError);
  expect(() => parse({ personId: id, personToken: id })).toThrow(z.ZodError);
  return true;
}

describe("moves that the tool registry must not offer", () => {
  const peopleReads = employer("read").filter((move) =>
    move.outputKeys.some((key) => PERSON_KEY.test(key)),
  );

  it("a company reads people only from something it already holds, never from the market (ADR-0134, ADR-0139)", () => {
    expect(
      breaking(
        peopleReads,
        (move) => !move.required.some((key) => REFERENCE.test(key)) && !requiresOneCandidate(move),
      ),
      "employer-side people search (ADR-0134) and the platform-wide candidate lists (ADR-0139) are retired: " +
        "a read that returns people requires a job, pool, thread, candidacy, evaluation request or person",
    ).toEqual([
      // Its rows are the organization's own threads: each one is already a relation.
      "list_employer_threads",
    ]);
  });

  it("a company composes no query over people (ADR-0134)", () => {
    const allowed = (key: string) =>
      REFERENCE.test(key) || ACTING_PERSON.includes(key) || PAGING.includes(key);
    expect(
      breaking(peopleReads, (move) => !move.arguments.every(allowed)),
      "employer-side people search is retired (ADR-0134): a read that returns people takes " +
        "references, the acting person, paging, status and direction, and no search condition",
    ).toEqual([]);
  });

  it("a pool gains and loses one named person at a time (ADR-0141)", () => {
    expect(
      breaking(
        employer("write", "pool"),
        (move) =>
          !move.required.some((key) => key === "personId" || key === "personToken") &&
          !requiresOneCandidate(move),
      ),
      "talent-pool auto rules are retired (ADR-0141): a pool write requires the one person that it moves",
    ).toEqual([]);
  });

  it("a company writes only into a thread that exists (ADR-0135)", () => {
    expect(
      breaking(employer("write", "thread"), (move) => !move.required.includes("threadId")),
      "employer-initiated outreach is retired (ADR-0135): a company's thread write requires an existing thread",
    ).toEqual([
      // It names the pair, and refuses one whose interest is not mutual.
      "propose_conversation_interview_slot",
    ]);
  });

  it("only a transition can name a candidate in addition to the actor (ADR-0116)", () => {
    const others = (move: Move) =>
      move.inputKeys.filter((key) => PERSON_KEY.test(key) && !ACTING_PERSON.includes(key));
    const writes = employer("write", "pipeline");
    expect(
      breaking(writes, (move) => others(move).length > 0),
      "only transition_candidacy can identify the candidate by personId",
    ).toEqual([
      // It names the candidate of a job with mutual interest, which may hold no candidacy yet.
      "transition_candidacy",
    ]);
    expect(writes.flatMap(others)).toEqual(["personId"]);
  });

  it("a person's agent acts on a job through interest, and opens no selection record (docs/product-canon.md §7–§8)", () => {
    expect(
      breaking(candidateWrites, (move) =>
        move.inputKeys.some((key) => /^(job|posting|jobPosting)Ids?$/i.test(key)),
      ),
      "the application door is retired (docs/product-canon.md §7–§8): the writes of a person's agent on a job " +
        "are the interest, its annotation and the pass",
    ).toEqual(["annotate_interest", "express_interest", "pass_match_card"]);
  });

  it("a person's agent replies, asks for a proposal or shares a material in a conversation, and asks for no change of terms (ADR-0135)", () => {
    expect(
      breaking(candidateWrites, (move) =>
        move.inputKeys.some((key) => /(thread|conversation)Id$/i.test(key)),
      ),
      "the terms-consultation lane is retired (ADR-0135): the writes of a person's agent in a conversation " +
        "are a reply, a request for a proposal and a share of a material",
    ).toEqual(["grant_material_share", "reply_to_conversation", "request_proposal"]);
  });
});
