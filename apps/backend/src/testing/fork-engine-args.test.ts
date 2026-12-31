import { expect, test } from "vitest";

// Forks inherit engine flags from their parent even when the test never requests them.
test("the fork carries --no-sparkplug exactly when its engine is V8 13.6", () => {
  expect(process.execArgv.includes("--no-sparkplug")).toBe(process.versions.v8.startsWith("13.6."));
});
