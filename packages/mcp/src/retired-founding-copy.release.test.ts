import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { retiredClaims } from "./testing/retired-founding-claims";

// Include the Docker example because operators read its instructions before configuring a
// provider.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("retired founding copy in the docker operator copy (ADR-0119, ADR-0135)", () => {
  it("docker/.env.example carries no retired founding claim", () => {
    const text = readFileSync(join(repoRoot, "docker", ".env.example"), "utf8");

    // Not read empty (measured 8.4k chars when the sweep moved here).
    expect(text.length).toBeGreaterThan(400);
    expect(retiredClaims(text)).toEqual([]);
  });
});
