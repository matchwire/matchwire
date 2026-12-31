import type { DisclosureContext } from "@matchwire/schema";
import { expect, expectTypeOf, it } from "vitest";
import { getJobExternalPublication as read } from "./job-external-publication-read";
import type { AnyDb } from "./transaction";

it("requires trusted staff read arguments, with no credential, scope or clock argument", async () => {
  type Args = Parameters<typeof read>;
  expectTypeOf<Args>().toEqualTypeOf<
    [Args[0], DisclosureContext, { side: "staff"; personId: string | null }, string]
  >();
  expectTypeOf<null>().not.toExtend<Args[1]>();
  expectTypeOf<{ side: "candidate_or_engine" }>().not.toExtend<Args[2]>();
  const db = {} as AnyDb;
  const viewer = { side: "staff", personId: null } as const;
  // @ts-expect-error missing trusted context is a wiring error, never an unscoped read.
  await expect(read(db, null, viewer, "invalid")).rejects.toThrow("organization");
  await expect(read(db, { organizationId: "org" }, viewer, "invalid")).resolves.toBeNull();
});
