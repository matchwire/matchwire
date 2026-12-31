import { randomUUID } from "node:crypto";
import { closeDb, persons } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  reportsMarketAsidePoint,
} from "@matchwire/edition";
import { loadInlineEdition, resetEditionState } from "@matchwire/edition/testing";
import type { CandidateProfile } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "./auth/candidate-actions.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { loader as reportsLoader } from "./routes/reports";

/**
 * The one seam a module reaches the candidate report's market section
 * through, pinned here at its boundary with a fake, over the real /reports
 * loader (ADR-0056): the data its fragment loads at the point
 * `reports.market-aside`. Community has nothing there: no point's key in the
 * loader's data, and none of the keys the core's own market-rate read once
 * shipped — the loader reads no market-rate model in any edition, so the
 * key set is pinned by identity. What the production `load` answers lives
 * beside it in the EE package.
 */

/**
 * The server-side function tables of a build with a fragment at the point,
 * swapped per test: `loads` for the point that loads. Empty, as a community
 * build's, unless a test fills them.
 */
const fragments = vi.hoisted(() => ({
  loads: {} as Record<string, unknown>,
  texts: {} as Record<string, unknown>,
}));
vi.mock("./edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return fragments.loads;
  },
  get editionWebFragmentTexts() {
    return fragments.texts;
  },
}));

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
  resetEditionState();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // Default per test: decided COMMUNITY edition (the boot default).
  resetEditionState();
  await loadEdition({ env: {} });
  fragments.loads = {};
  fragments.texts = {};
});

/** An EE edition with nothing registered beyond its name: the fragment's table is the only seam here. */
async function loadEeMarker(): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
  });
}

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id };
}

/**
 * The person's saved conditions, written as the product writes them: the
 * desired salary rows the frame's floors derive from, and the intent the
 * report's paused state turns on (a report without an outward intent is
 * paused; `actively_looking` is an outward one).
 */
async function saveConditions(
  personId: string,
  conditions: {
    desiredSalaries?: readonly { currency: string; min: number }[];
    mobility?: "actively_looking" | "not_looking";
  },
): Promise<void> {
  const [row] = await t.db
    .select({ resume: persons.resume })
    .from(persons)
    .where(eq(persons.id, personId));
  if (row === undefined) throw new Error("person missing");
  await t.db
    .update(persons)
    .set({
      resume: {
        ...row.resume,
        ...(conditions.desiredSalaries === undefined
          ? {}
          : { desiredSalaries: conditions.desiredSalaries }),
        ...(conditions.mobility === undefined
          ? {}
          : {
              mobility: conditions.mobility,
              openToWork: conditions.mobility === "actively_looking",
            }),
      } as unknown as CandidateProfile,
    })
    .where(eq(persons.id, personId));
}

async function runLoader(cookie: string): Promise<Record<string, unknown>> {
  const request = new Request("http://localhost/reports", { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await reportsLoader({ request, context, params: {} } as unknown as Parameters<
      typeof reportsLoader
    >[0]);
    return new Response(null);
  });
  return result as Record<string, unknown>;
}

/** A fake `load` at the point that records its arguments and answers `answer`. */
function fakeLoad(answer: unknown): { calls: unknown[] } {
  const calls: unknown[] = [];
  fragments.loads = {
    [reportsMarketAsidePoint.id]: (args: unknown) => {
      calls.push(args);
      return answer;
    },
  };
  return { calls };
}

describe("community — no fragment", () => {
  it("the loader's data is the page's own keys alone: neither the point's key nor any key of a module's reads", async () => {
    const { cookie } = await candidateSession();
    const data = await runLoader(cookie);
    expect(data.market).not.toBeNull();
    // Pinned by identity, so a key a module's reads once shipped under cannot
    // come back unnoticed, whatever it is spelled.
    expect(Object.keys(data).sort()).toEqual([
      "hasProfileMaterial",
      "jobTitles",
      "market",
      "metaTitle",
      "report",
      "timeZone",
      "window",
    ]);
    expect(reportsMarketAsidePoint.id in data).toBe(false);
  });
});

describe("EE — a fragment's load at reports.market-aside", () => {
  it("is handed the person's saved lower bounds per currency and nothing else, and what it answers rides the loader's data under the point's id", async () => {
    await loadEeMarker();
    const { calls } = fakeLoad({ marker: "x" });
    const { cookie, personId } = await candidateSession();
    await saveConditions(personId, {
      desiredSalaries: [
        { currency: "JPY", min: 6_000_000 },
        { currency: "USD", min: 90_000 },
      ],
      mobility: "actively_looking",
    });
    const data = await runLoader(cookie);
    expect(calls).toHaveLength(1);
    const args = calls[0] as Record<string, unknown>;
    expect(Object.keys(args)).toEqual(["salaryMinByCurrency"]);
    expect(args.salaryMinByCurrency).toEqual({ JPY: 6_000_000, USD: 90_000 });
    // The same floors the page's own market tiles read.
    expect((data.market as { salaryMinByCurrency: unknown }).salaryMinByCurrency).toEqual(
      args.salaryMinByCurrency,
    );
    expect(data[reportsMarketAsidePoint.id]).toEqual({ marker: "x" });
    expect((data.report as { status: string }).status).not.toBe("paused");
  });

  it("is handed no floors for a person without saved salary rows", async () => {
    await loadEeMarker();
    const { calls } = fakeLoad({ marker: "x" });
    const { cookie } = await candidateSession();
    await runLoader(cookie);
    expect(calls).toEqual([{ salaryMinByCurrency: {} }]);
  });

  it("a load that answers null leaves no key", async () => {
    await loadEeMarker();
    fakeLoad(null);
    const { cookie } = await candidateSession();
    const data = await runLoader(cookie);
    expect(reportsMarketAsidePoint.id in data).toBe(false);
    expect(data.market).not.toBeNull();
  });

  it("is asked on a paused report too, as the page's own gate always was", async () => {
    await loadEeMarker();
    const { calls } = fakeLoad({ marker: "x" });
    const { cookie, personId } = await candidateSession();
    await saveConditions(personId, {
      desiredSalaries: [{ currency: "JPY", min: 6_000_000 }],
      mobility: "not_looking",
    });
    const data = await runLoader(cookie);
    expect((data.report as { status: string }).status).toBe("paused");
    expect(calls).toEqual([{ salaryMinByCurrency: { JPY: 6_000_000 } }]);
    expect(data[reportsMarketAsidePoint.id]).toEqual({ marker: "x" });
  });

  it("is not asked in a build without a fragment at the point, whichever edition is loaded", async () => {
    await loadEeMarker();
    const { cookie } = await candidateSession();
    const data = await runLoader(cookie);
    expect(reportsMarketAsidePoint.id in data).toBe(false);
  });
});
