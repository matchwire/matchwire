import { describe, expect, it } from "vitest";
import { runEmbedOccupations } from "./embed-occupations";

function deps(overrides: Partial<Parameters<typeof runEmbedOccupations>[0]> = {}) {
  const logs: string[] = [];
  const errors: string[] = [];
  let dbCallCount = 0;
  return {
    logs,
    errors,
    dbCallCount: () => dbCallCount,
    deps: {
      env: {},
      db: () => {
        dbCallCount += 1;
        throw new Error("the database must not be opened in this test");
      },
      embed: async (texts: string[]) => texts.map(() => []),
      model: "test-model",
      log: (line: string) => logs.push(line),
      error: (line: string) => errors.push(line),
      ...overrides,
    },
  };
}

describe("embed-occupations", () => {
  it.each([
    ["an empty string", { OPENAI_API_KEY: "" }],
    ["unset", {}],
  ])(
    "refuses in one line and exits 1 with the key %s — never a silent zero",
    async (_label, env) => {
      const t = deps({ env });
      expect(await runEmbedOccupations(t.deps)).toBe(1);
      expect(t.errors).toHaveLength(1);
      expect(t.errors[0]).toMatch(/OPENAI_API_KEY is not set/);
      expect(t.logs).toEqual([]);
      expect(t.dbCallCount()).toBe(0);
    },
  );

  it("with a key, opens the database and drives the choke", async () => {
    const t = deps({ env: { OPENAI_API_KEY: "sk-test" } });
    // The fake db throws on first touch: the run reached the choke, which is
    // what this test pins — the choke itself is exercised by the db lane.
    await expect(runEmbedOccupations(t.deps)).rejects.toThrow(/must not be opened/);
    expect(t.dbCallCount()).toBe(1);
    expect(t.errors).toEqual([]);
  });
});
