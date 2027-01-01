import fc from "fast-check";
import { expect, it } from "vitest";
import { consentOptions } from "./consent-tier";

it("offers reads only for a mixed grant and never adds permissions", () => {
  const reads = ["evaluation:read", "added:read"];
  const writes = ["posting:write", "added:write"];
  const keep = [...reads, "openid", "profile", "email", "offline_access"];
  fc.assert(
    fc.property(fc.shuffledSubarray([...keep, ...writes, "future"]), (requested) => {
      const mixed =
        requested.some((s) => reads.includes(s)) && requested.some((s) => writes.includes(s));
      expect(consentOptions(requested)).toEqual({
        full: requested,
        read: mixed ? requested.filter((s) => keep.includes(s)) : null,
      });
    }),
  );
});
