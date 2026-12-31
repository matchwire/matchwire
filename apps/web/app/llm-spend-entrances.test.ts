import type { LlmSpendLane, LlmSpendSeam } from "@matchwire/db";
import { JOB_BRIEF_GUIDE_POINTS } from "@matchwire/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/react-router", () => ({ captureMessage: vi.fn() }));

const seams = vi.hoisted(() => ({
  interpretSearchQueryOutcome: vi.fn(),
  classifyPrivateConditionOutcome: vi.fn(),
  classifyJobConditionOutcome: vi.fn(),
  readAvailabilityNoteOutcome: vi.fn(),
}));
// The loose `importOriginal` type is deliberate: `rewrite-seam-guard.test.ts`
// sweeps this directory for the agent package's import specifier, and a
// test's mock factory is not a seam.
vi.mock("@matchwire/agent", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...seams,
}));

const stores = vi.hoisted(() => ({
  getDb: vi.fn(() => ({})),
  getJobPosting: vi.fn(),
  getJobBrief: vi.fn(),
  addPrivateConditions: vi.fn(),
  addJobConditions: vi.fn(),
  respondToInterviewSlot: vi.fn(),
  registerAvailabilityFromNote: vi.fn(),
  getPersonTimeZone: vi.fn(async () => "Asia/Tokyo"),
}));
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  ...stores,
}));

import { respondToSlotForPerson } from "./applications.server";
import { runBriefGuide } from "./brief-guide.server";
import { interpretQueryForSearch } from "./interpret-query.server";
import { addConditionsForJob } from "./job-conditions.server";
import { addConditionsForPerson } from "./private-conditions.server";

function fakeSpend(): { spend: LlmSpendSeam; lanes: LlmSpendLane[] } {
  const lanes: LlmSpendLane[] = [];
  const spend: LlmSpendSeam = async (lane, fn) => {
    try {
      return await fn();
    } finally {
      lanes.push(lane);
    }
  };
  return { spend, lanes };
}

/**
 * The choke's add verb as the compile lane sees it: one classify per
 * sentence, nothing stored. Both chokes take the raw input as their LAST
 * string argument (after the ids) and the seam as the last argument.
 */
const classifyEachSentence = async (
  ...args: unknown[]
): Promise<{ text: string; result: unknown }[]> => {
  const input = args.filter((arg): arg is string => typeof arg === "string").at(-1) ?? "";
  const deps = args.at(-1) as { classify: (text: string) => Promise<unknown> };
  const texts = input.split("。").filter((text) => text !== "");
  return await Promise.all(
    texts.map(async (text) => ({ text, result: await deps.classify(text) })),
  );
};

/** The conversion entrance as the reading lane sees it: read the words once, store nothing. */
const readOnce = async (
  _db: unknown,
  _input: unknown,
  deps: { read: (text: string) => Promise<unknown> },
) => {
  const read = await deps.read("Weekdays after 7 pm");
  return read === null ? { outcome: "unreadable" } : { outcome: "registered", addedCount: 1 };
};

beforeEach(() => {
  vi.clearAllMocks();
  stores.addPrivateConditions.mockImplementation(classifyEachSentence);
  stores.addJobConditions.mockImplementation(classifyEachSentence);
  stores.registerAvailabilityFromNote.mockImplementation(readOnce);
});

describe("interpretQueryForSearch for search queries", () => {
  it("one interpretation is one row on `search_interpretation`, the outcome passed through", async () => {
    seams.interpretSearchQueryOutcome.mockResolvedValue({ kind: "keyword" });
    const { spend, lanes } = fakeSpend();
    await expect(
      interpretQueryForSearch({ query: "SRE in Tokyo", locale: "ja" }, { spend }),
    ).resolves.toEqual({ kind: "keyword" });
    expect(lanes).toEqual(["search_interpretation"]);
  });

  it("a seam that throws is still one attempt, and the answer stays the keyword fallback's `unavailable`", async () => {
    seams.interpretSearchQueryOutcome.mockRejectedValue(new Error("wiring"));
    const { spend, lanes } = fakeSpend();
    await expect(
      interpretQueryForSearch({ query: "SRE in Tokyo", locale: "ja" }, { spend }),
    ).resolves.toEqual({ kind: "unavailable", reason: "unexpected_error" });
    expect(lanes).toEqual(["search_interpretation"]);
  });

  it("a ledger the database cannot take degrades to the same `unavailable` — nothing here ever throws to the action", async () => {
    seams.interpretSearchQueryOutcome.mockResolvedValue({ kind: "keyword" });
    await expect(
      interpretQueryForSearch(
        { query: "SRE in Tokyo", locale: "ja" },
        {
          spend: async () => {
            throw new Error("ledger unreachable");
          },
        },
      ),
    ).resolves.toEqual({ kind: "unavailable", reason: "unexpected_error" });
  });
});

describe("runBriefGuide for candidate statements", () => {
  const context = { organizationId: "org" };
  const guide = {
    points: JOB_BRIEF_GUIDE_POINTS.map((point) => ({ point, status: "ok", note: "Enough." })),
  };

  it("one saved brief judged is one row on `brief_guide`", async () => {
    stores.getJobPosting.mockResolvedValue({ posting: { baseSalary: undefined } });
    stores.getJobBrief.mockResolvedValue(null);
    const generate = vi.fn(async () => ({ text: JSON.stringify(guide) }));
    const { spend, lanes } = fakeSpend();
    const result = await runBriefGuide(context, "person", "job", "ja", {
      generate: generate as never,
      spend,
    });
    expect(result).not.toBeNull();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(lanes).toEqual(["brief_guide"]);
  });

  it("a model failure is one attempt and propagates (the route's guide-unavailable)", async () => {
    stores.getJobPosting.mockResolvedValue({ posting: { baseSalary: undefined } });
    stores.getJobBrief.mockResolvedValue(null);
    const generate = vi.fn(async () => {
      throw new Error("timeout");
    });
    const { spend, lanes } = fakeSpend();
    await expect(
      runBriefGuide(context, "person", "job", "ja", { generate: generate as never, spend }),
    ).rejects.toThrow("timeout");
    expect(lanes).toEqual(["brief_guide"]);
  });

  it("an invisible job answers null before any model call — no row", async () => {
    stores.getJobPosting.mockResolvedValue(null);
    const generate = vi.fn();
    const { spend, lanes } = fakeSpend();
    await expect(
      runBriefGuide(context, "person", "job", "ja", { generate: generate as never, spend }),
    ).resolves.toBeNull();
    expect(generate).not.toHaveBeenCalled();
    expect(lanes).toEqual([]);
  });
});

describe("adds one preference or job condition per sentence", () => {
  const classified = {
    kind: "classified",
    value: { classification: "subjective", conceptTags: [], rule: null },
  };

  it("addConditionsForPerson: two sentences, two rows on `condition_compile`", async () => {
    seams.classifyPrivateConditionOutcome.mockResolvedValue(classified);
    const { spend, lanes } = fakeSpend();
    await expect(
      addConditionsForPerson(
        "person",
        "Only fully remote jobs。I prefer a good company culture。",
        {
          spend,
        },
      ),
    ).resolves.toEqual({ ok: true });
    expect(seams.classifyPrivateConditionOutcome).toHaveBeenCalledTimes(2);
    expect(lanes).toEqual(["condition_compile", "condition_compile"]);
  });

  it("addConditionsForPerson: a sentence the seam could not classify is still one attempt", async () => {
    seams.classifyPrivateConditionOutcome.mockResolvedValue({
      kind: "unavailable",
      reason: "timeout",
    });
    const { spend, lanes } = fakeSpend();
    await addConditionsForPerson("person", "Unclassifiable.", { spend });
    expect(lanes).toEqual(["condition_compile"]);
  });

  it("addConditionsForJob: two sentences, two rows on `condition_compile`", async () => {
    seams.classifyJobConditionOutcome.mockResolvedValue({
      kind: "classified",
      value: { classification: "subjective", rule: null },
    });
    const { spend, lanes } = fakeSpend();
    await expect(
      addConditionsForJob(
        { organizationId: "org" },
        "staff",
        "job",
        "No fully remote work。At least five years of professional Java experience。",
        { spend },
      ),
    ).resolves.toEqual({ ok: true });
    expect(seams.classifyJobConditionOutcome).toHaveBeenCalledTimes(2);
    expect(lanes).toEqual(["condition_compile", "condition_compile"]);
  });

  it("addConditionsForJob: a sentence the seam could not classify is still one attempt", async () => {
    seams.classifyJobConditionOutcome.mockResolvedValue({
      kind: "unavailable",
      reason: "timeout",
    });
    const { spend, lanes } = fakeSpend();
    await addConditionsForJob({ organizationId: "org" }, "staff", "job", "Unclassifiable.", {
      spend,
    });
    expect(lanes).toEqual(["condition_compile"]);
  });
});

describe("respondToSlotForPerson for unavailable times", () => {
  const SLOT = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const PERSON = "0b54f38a-1f27-4b13-9c04-3e6a1d1f2a01";

  it("a decline with words reads them once: one row on `availability_note`", async () => {
    stores.respondToInterviewSlot.mockResolvedValue({
      candidateAvailabilityNote: "Weekdays after 7 pm",
    });
    seams.readAvailabilityNoteOutcome.mockResolvedValue({
      kind: "read",
      value: { readable: true, bands: [] },
    });
    const { spend, lanes } = fakeSpend();
    await expect(
      respondToSlotForPerson(
        {
          personId: PERSON,
          slotId: SLOT,
          response: "declined",
          availabilityNote: "Weekdays after 7 pm",
        },
        { spend },
      ),
    ).resolves.toEqual({ ok: true });
    expect(seams.readAvailabilityNoteOutcome).toHaveBeenCalledTimes(1);
    expect(lanes).toEqual(["availability_note"]);
  });

  it("a reading the seam could not give is still one attempt, and the response stands", async () => {
    stores.respondToInterviewSlot.mockResolvedValue({ candidateAvailabilityNote: "Next week" });
    seams.readAvailabilityNoteOutcome.mockResolvedValue({ kind: "unavailable", reason: "timeout" });
    const { spend, lanes } = fakeSpend();
    await expect(
      respondToSlotForPerson(
        { personId: PERSON, slotId: SLOT, response: "declined", availabilityNote: "Next week" },
        { spend },
      ),
    ).resolves.toEqual({ ok: true });
    expect(lanes).toEqual(["availability_note"]);
  });

  it("a decline without words reads nothing and spends nothing", async () => {
    stores.respondToInterviewSlot.mockResolvedValue({ candidateAvailabilityNote: null });
    const { spend, lanes } = fakeSpend();
    await respondToSlotForPerson(
      { personId: PERSON, slotId: SLOT, response: "declined" },
      { spend },
    );
    expect(stores.registerAvailabilityFromNote).not.toHaveBeenCalled();
    expect(seams.readAvailabilityNoteOutcome).not.toHaveBeenCalled();
    expect(lanes).toEqual([]);
  });
});
