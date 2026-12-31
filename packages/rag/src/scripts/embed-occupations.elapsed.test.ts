import { reembedOccupations } from "@matchwire/db";
import { afterEach, expect, it, vi } from "vitest";
import { runEmbedOccupations } from "./embed-occupations";

// Only this file replaces the choke; the other suite keeps the real module.
vi.mock(import("@matchwire/db"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, reembedOccupations: vi.fn(actual.reembedOccupations) };
});

afterEach(() => {
  vi.useRealTimers();
});

it("reports the embedded count and the elapsed time in seconds to one decimal", async () => {
  vi.useFakeTimers();
  vi.mocked(reembedOccupations).mockImplementationOnce(async () => {
    vi.advanceTimersByTime(1500);
    return { embedded: 3 };
  });
  const logs: string[] = [];
  const errors: string[] = [];
  expect(
    await runEmbedOccupations({
      env: { OPENAI_API_KEY: "sk-test" },
      db: vi.fn<Parameters<typeof runEmbedOccupations>[0]["db"]>(),
      embed: async (texts: string[]) => texts.map(() => []),
      model: "test-model",
      log: (line: string) => logs.push(line),
      error: (line: string) => errors.push(line),
    }),
  ).toBe(0);
  expect(logs).toEqual(["embed-occupations: embedded 3 occupations with test-model in 1.5s"]);
  expect(errors).toEqual([]);
});
