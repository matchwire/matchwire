import { describe, expect, it } from "vitest";
import type { ReindexPersonInput } from "./reindex";

describe("reindexPerson input", () => {
  it("is person-scoped: an organization key is a compile error, not an ignored field", () => {
    // Persons are service-global, and the queue envelope already strips the
    // pre-rename key (queue.test.ts), so an in-code caller scoping a person
    // re-index to an organization must not compile.
    const input: ReindexPersonInput = {
      // @ts-expect-error -- ReindexPersonInput carries no organization axis
      organizationId: "00000000-0000-4000-8000-00000000a001",
      personId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    };
    expect(input).toBeDefined();
  });
});
