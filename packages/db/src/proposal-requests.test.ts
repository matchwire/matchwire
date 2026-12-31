import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CHOKE_WRITE_PROTECTION } from "./choke-write-coverage";
import { foldProposalRequestLines } from "./proposal-requests";
import { proposalRequests } from "./schema";

/**
 * Append-only by the choke (ADR-0231): the table carries no
 * `forbid_mutation` trigger — the trigger would refuse the erasure CASCADE
 * the row must follow — so the one writer the choke registry names is held
 * to INSERT alone here, the DB-free half of the posture the migration
 * comment states.
 */
describe("proposal-requests.ts is the one writer, and it only inserts", () => {
  const owners = CHOKE_WRITE_PROTECTION.proposal_requests?.owners ?? [];

  it("the choke registry names exactly this module", () => {
    expect(owners).toEqual(["packages/db/src/proposal-requests.ts"]);
  });

  it("the owner composes no UPDATE and no DELETE on the table", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./proposal-requests.ts", import.meta.url)),
      "utf8",
    )
      // Comments are prose about the posture; the pin reads the code alone.
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
    expect(source).toContain(".insert(proposalRequests)");
    // Any spelling of a mutation — drizzle's builders on any alias of the
    // table, or raw SQL in either case — is red; the walk over OTHER modules
    // belongs to the choke sweep.
    expect(source).not.toMatch(/\.(update|delete)\(/);
    expect(source).not.toMatch(/\b(update|delete|truncate)\b/i);
  });
});

describe("proposal_requests — the record and its predicate", () => {
  it("the row holds the fact only — its column set is pinned by identity: no answer, no closed mark, no free text", () => {
    expect(Object.keys(getTableColumns(proposalRequests)).sort()).toEqual(
      ["id", "organizationId", "personId", "threadId", "requestedAt", "createdAt"].sort(),
    );
    expect(
      Object.values(getTableColumns(proposalRequests)).map((column) => column.columnType as string),
    ).not.toContain("PgText");
  });
});

/**
 * The request lines of one page of a chat are a fold of that page's own
 * rows (ADR-0231 Decision 5): the properties below are the rule itself,
 * stated over any requests and any proposal instants.
 */

const at = (ms: number) => new Date(ms);

/** Requests oldest first, as the read hands them over, and any proposal instants. */
const page = fc.record({
  requests: fc
    .array(fc.integer({ min: 0, max: 60 }), { maxLength: 8 })
    .map((instants) =>
      [...instants]
        .sort((a, b) => a - b)
        .map((ms, index) => ({ requestId: `request-${index}`, requestedAt: at(ms) })),
    ),
  proposals: fc
    .array(fc.integer({ min: 0, max: 60 }), { maxLength: 8 })
    .map((instants) => instants.map((ms) => ({ occurredAt: at(ms) }))),
});

const between = (proposals: readonly { occurredAt: Date }[], from: Date, to: Date): boolean =>
  proposals.some((proposal) => from <= proposal.occurredAt && proposal.occurredAt <= to);

describe("foldProposalRequestLines", () => {
  it("lists a subsequence of the requests that begins with the first", () => {
    fc.assert(
      fc.property(page, ({ requests, proposals }) => {
        const lines = foldProposalRequestLines(requests, proposals);
        expect(requests.filter((request) => lines.includes(request))).toEqual(lines);
        expect(lines[0]).toBe(requests[0]);
      }),
    );
  });

  it("puts a proposal between any two neighbouring lines", () => {
    fc.assert(
      fc.property(page, ({ requests, proposals }) => {
        const lines = foldProposalRequestLines(requests, proposals);
        for (const [index, line] of lines.entries()) {
          const before = lines[index - 1];
          if (before === undefined) continue;
          expect(between(proposals, before.requestedAt, line.requestedAt)).toBe(true);
        }
      }),
    );
  });

  it("drops a request exactly when no proposal stands between the request before it and itself", () => {
    fc.assert(
      fc.property(page, ({ requests, proposals }) => {
        const lines = foldProposalRequestLines(requests, proposals);
        for (const [index, request] of requests.entries()) {
          const before = requests[index - 1];
          if (before === undefined) continue;
          expect(lines.includes(request)).toBe(
            between(proposals, before.requestedAt, request.requestedAt),
          );
        }
      }),
    );
  });

  it("keeps every request when a proposal stands between each two", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 20 }), { minLength: 1, maxLength: 8 }),
        (gaps) => {
          // request, proposal, request, proposal, … at strictly rising instants.
          let clock = 0;
          const requests: { requestId: string; requestedAt: Date }[] = [];
          const proposals: { occurredAt: Date }[] = [];
          for (const [index, gap] of gaps.entries()) {
            clock += gap;
            requests.push({ requestId: `request-${index}`, requestedAt: at(clock) });
            clock += gap;
            proposals.push({ occurredAt: at(clock) });
          }
          expect(foldProposalRequestLines(requests, proposals)).toEqual(requests);
        },
      ),
    );
  });

  it("reads no row with an instant after a request to decide it", () => {
    fc.assert(
      fc.property(page, fc.integer({ min: 0, max: 8 }), ({ requests, proposals }, upTo) => {
        const request = requests[upTo];
        if (request === undefined) return;
        const earlier = {
          requests: requests.slice(0, upTo + 1),
          proposals: proposals.filter((proposal) => proposal.occurredAt <= request.requestedAt),
        };
        expect(
          foldProposalRequestLines(earlier.requests, earlier.proposals).includes(request),
        ).toBe(foldProposalRequestLines(requests, proposals).includes(request));
      }),
    );
  });
});
