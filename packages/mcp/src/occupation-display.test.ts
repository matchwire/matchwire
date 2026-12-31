import { getOccupationNames, getPersonLocale } from "@matchwire/db";
import { describe, expect, it, vi } from "vitest";
import { occupationNamer, readerLocale } from "./occupation-display";
import type { ToolContext } from "./tool";

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getPersonLocale: vi.fn(),
  getOccupationNames: vi.fn(),
}));

// Select the locale of the person represented by the call.

const BOUND = "00000000-0000-4000-8000-00000000b0b0";
const SUBJECT = "00000000-0000-4000-8000-00000000cafe";
const ACTOR = "00000000-0000-4000-8000-00000000ac70";

function context(
  personId: string | null,
  locale?: "en" | "ja",
  realm: "candidate" | "employer" = "candidate",
): ToolContext {
  return {
    db: {} as ToolContext["db"],
    viewer: { organizationId: "org", viewerToken: "viewer" },
    credential: { scopes: ["*"], personId, realm },
    ...(locale !== undefined && { locale }),
  };
}

describe("readerLocale", () => {
  it("a bound credential reads in the bound person's saved locale, whatever the input names, on either realm", async () => {
    vi.mocked(getPersonLocale).mockReset().mockResolvedValue("zh-Hant");
    expect(await readerLocale(context(BOUND, "en"), { personId: SUBJECT })).toBe("zh-Hant");
    expect(
      await readerLocale(context(BOUND, "en", "employer"), {
        personId: SUBJECT,
        actorPersonId: ACTOR,
      }),
    ).toBe("zh-Hant");
    expect(vi.mocked(getPersonLocale).mock.calls).toEqual([
      [expect.anything(), { personId: BOUND }],
      [expect.anything(), { personId: BOUND }],
    ]);
  });

  it("an unbound candidate credential reads in its personId's saved locale; an unbound employer credential in its actorPersonId's", async () => {
    vi.mocked(getPersonLocale).mockReset().mockResolvedValue("ja");
    expect(await readerLocale(context(null, "en"), { personId: SUBJECT })).toBe("ja");
    expect(await readerLocale(context(null, "en", "employer"), { actorPersonId: ACTOR })).toBe(
      "ja",
    );
    expect(vi.mocked(getPersonLocale).mock.calls).toEqual([
      [expect.anything(), { personId: SUBJECT }],
      [expect.anything(), { personId: ACTOR }],
    ]);
  });

  it("an unbound employer credential never reads the locale of the candidate it reads about — personId is not the reader on that side", async () => {
    vi.mocked(getPersonLocale).mockReset().mockResolvedValue("zh-Hant");
    expect(await readerLocale(context(null, "ja", "employer"), { personId: SUBJECT })).toBe("ja");
    expect(await readerLocale(context(null, undefined, "employer"), { personId: SUBJECT })).toBe(
      "en",
    );
    // …and the other side's key is ignored on a candidate credential too.
    expect(await readerLocale(context(null, "ja"), { actorPersonId: ACTOR })).toBe("ja");
    expect(getPersonLocale).not.toHaveBeenCalled();
  });

  it("no person at all reads nothing and falls to the connection's language, then the default", async () => {
    vi.mocked(getPersonLocale).mockReset();
    expect(await readerLocale(context(null, "ja"))).toBe("ja");
    expect(await readerLocale(context(null))).toBe("en");
    expect(getPersonLocale).not.toHaveBeenCalled();
  });

  it("a person whose saved locale reads null falls through the same two steps", async () => {
    vi.mocked(getPersonLocale).mockReset().mockResolvedValue(null);
    expect(await readerLocale(context(BOUND, "ja"))).toBe("ja");
    expect(await readerLocale(context(null), { personId: SUBJECT })).toBe("en");
    expect(getPersonLocale).toHaveBeenCalledTimes(2);
  });
});

describe("occupationNamer", () => {
  const A = "00000000-0000-4000-8000-00000000000a";
  const B = "00000000-0000-4000-8000-00000000000b";
  const GHOST = "00000000-0000-4000-8000-0000000000ff";

  it("reads every list's numbers in ONE getOccupationNames call and applies the display rule per list: the column, else the stored name, else the number", async () => {
    vi.mocked(getOccupationNames)
      .mockReset()
      .mockResolvedValue(
        // The one-locale overload's map; the mock's type sees the "all" overload.
        new Map([
          [A, "網站可靠性工程師"],
          [B, "軟體工程師"],
        ]) as never,
      );
    const name = await occupationNamer(context(null), "zh-Hant", [
      [{ id: A, name: "SRE" }],
      undefined,
      [{ id: B }, { id: GHOST, name: "typed word" }, { id: A }],
    ]);
    expect(vi.mocked(getOccupationNames).mock.calls).toEqual([
      [expect.anything(), { ids: [A, B, GHOST, A], locale: "zh-Hant" }],
    ]);
    expect(name([{ id: A, name: "SRE" }])).toEqual([{ id: A, name: "網站可靠性工程師" }]);
    expect(name([{ id: B }, { id: GHOST, name: "typed word" }, { id: GHOST }])).toEqual([
      { id: B, name: "軟體工程師" },
      { id: GHOST, name: "typed word" },
      { id: GHOST, name: GHOST },
    ]);
  });

  it("an answer with no references reads nothing", async () => {
    vi.mocked(getOccupationNames).mockReset();
    const name = await occupationNamer(context(null), "en", [undefined, []]);
    expect(name([])).toEqual([]);
    expect(getOccupationNames).not.toHaveBeenCalled();
  });
});
