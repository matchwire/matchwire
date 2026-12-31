import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { upsertTrustedIssuer } from "./trusted-issuers";

/**
 * The input parse is the only thing that refuses a bad `issuerRef`: the
 * column takes any text. The database double has no method, so the refusal
 * must be the parse's own `ZodError`; a parse that went missing would reach
 * the double and fail with a TypeError instead.
 */
const untouchable = {} as never;
const context = { organizationId: "00000000-0000-4000-8000-00000000a001" };

function upsertInput(issuerRef: string) {
  return {
    actorPersonId: "00000000-0000-4000-8000-00000000c001",
    issuerRef,
    displayName: "Test Issuer",
    trustLevel: "authoritative" as const,
  };
}

describe("upsertTrustedIssuer", () => {
  it("rejects a non-did:web / non-https issuerRef at the boundary", async () => {
    await expect(
      upsertTrustedIssuer(untouchable, context, upsertInput("http://plain.example")),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      upsertTrustedIssuer(untouchable, context, upsertInput("did:key:z6Mk...")),
    ).rejects.toBeInstanceOf(ZodError);
  });
});
