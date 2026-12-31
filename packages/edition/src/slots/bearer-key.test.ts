import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEdition } from "../loader";
import { loadInlineEdition, resetEditionState } from "../testing";
import {
  BearerKeyAnswerError,
  type BearerKeyExtension,
  type BearerKeyPublicationAuthority,
  type BearerKeyPublicationQuestion,
  type BearerKeyQuestion,
  type BearerKeyResolution,
  bearerKeyExtensionSlot,
  confirmBearerKeyPublicationAuthority,
  resolveBearerKey,
} from "./bearer-key";
import { editionMetadataSlot } from "./metadata";

const METADATA = { name: "@matchwire/slots-bearer-key-test", version: "0.0.1" };
const RESOLVED: BearerKeyResolution = {
  organizationId: "org-1",
  subjectToken: "subject-1",
  scopes: ["search:read"],
  personId: null,
  credentialId: "key-1",
};
const PUBLICATION: BearerKeyPublicationQuestion = {
  credentialId: "key-1",
  organizationId: "org-1",
  personId: "person-1",
  subjectToken: "subject-1",
  db: {},
};
const MAY_PUBLISH: BearerKeyPublicationAuthority = { viewerPersonId: "person-1" };
/** Refuses every publication: the member a test about `resolve` does not care about. */
const refusing = async (): Promise<BearerKeyPublicationAuthority | null> => null;

async function loadWith(extension: BearerKeyExtension): Promise<void> {
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(bearerKeyExtensionSlot, extension);
  });
}

afterEach(() => {
  resetEditionState();
});

describe("bearerKeyExtensionSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(bearerKeyExtensionSlot.id).toBe("bearer-key");
    expect(bearerKeyExtensionSlot.key).toBe(Symbol.for("matchwire.edition.slot:bearer-key"));
  });
});

describe("the extension type — what a slot accepts at compile time", () => {
  it("an implementation may need less than the question, never more", () => {
    const extension: BearerKeyExtension = {
      // @ts-expect-error — the slot hands over the secret only; an implementation cannot require more.
      resolve: async (question: BearerKeyQuestion & { readonly realm: string }) =>
        question.realm === "employer" ? RESOLVED : null,
      confirmPublicationAuthority: refusing,
    };
    const needsLess: BearerKeyExtension = {
      resolve: async () => null,
      confirmPublicationAuthority: refusing,
    };
    void extension;
    void needsLess;
  });
});

describe("resolveBearerKey — community answers null", () => {
  it("answers null without consulting anything", async () => {
    await loadEdition({ env: {} });
    await expect(resolveBearerKey("any-secret")).resolves.toBeNull();
  });
});

describe("resolveBearerKey — a registered module answers", () => {
  it("hands the secret over as the question and the resolution back as given", async () => {
    const resolve = vi.fn(async (question: BearerKeyQuestion) =>
      question.secret === "known" ? RESOLVED : null,
    );
    await loadWith({ resolve, confirmPublicationAuthority: refusing });
    await expect(resolveBearerKey("known")).resolves.toBe(RESOLVED);
    await expect(resolveBearerKey("unknown")).resolves.toBeNull();
    expect(resolve.mock.calls.map(([question]) => question)).toEqual([
      { secret: "known" },
      { secret: "unknown" },
    ]);
  });

  it("rejects with what the module threw — the reader holds no rule of its own", async () => {
    const failure = new Error("test-ee key store unreachable");
    await loadWith({
      resolve: async () => {
        throw failure;
      },
      confirmPublicationAuthority: refusing,
    });
    await expect(resolveBearerKey("known")).rejects.toBe(failure);
  });

  it.each([
    ["undefined", undefined, /got undefined/],
    ["a string", "yes", /got string/],
    ["a missing member", { ...RESOLVED, credentialId: undefined }, /credentialId is not a string/],
    ["an extra member", { ...RESOLVED, realm: "employer" }, /keys \[/],
    [
      "an empty organization",
      { ...RESOLVED, organizationId: "" },
      /organizationId is not a string/,
    ],
    ["scopes as a string", { ...RESOLVED, scopes: "x" }, /scopes is not an array of strings/],
    ["a scope that is not a string", { ...RESOLVED, scopes: [1] }, /scopes is not an array/],
    ["a numeric personId", { ...RESOLVED, personId: 1 }, /personId is neither/],
  ])(
    "an answer that is %s is a BearerKeyAnswerError, never a caller",
    async (_, answer, detail) => {
      await loadWith({
        resolve: async () => answer as unknown as BearerKeyResolution,
        confirmPublicationAuthority: refusing,
      });
      const error = await resolveBearerKey("known").then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(BearerKeyAnswerError);
      expect((error as Error).message).toMatch(detail);
      expect((error as Error).message).toContain('slot "bearer-key"');
    },
  );

  it("a resolution with a bound person and a wildcard scope passes the shape check as given", async () => {
    const bound: BearerKeyResolution = { ...RESOLVED, personId: "person-1", scopes: ["*"] };
    await loadWith({ resolve: async () => bound, confirmPublicationAuthority: refusing });
    await expect(resolveBearerKey("known")).resolves.toBe(bound);
  });
});

describe("confirmBearerKeyPublicationAuthority — community refuses", () => {
  it("answers null without consulting anything: no key may publish where there is no key", async () => {
    await loadEdition({ env: {} });
    await expect(confirmBearerKeyPublicationAuthority(PUBLICATION)).resolves.toBeNull();
  });
});

describe("confirmBearerKeyPublicationAuthority — a registered module answers", () => {
  it("hands the question over as given and the authority back as given; null is the refusal", async () => {
    const confirmPublicationAuthority = vi.fn(async (question: BearerKeyPublicationQuestion) =>
      question.credentialId === "key-1" ? MAY_PUBLISH : null,
    );
    await loadWith({ resolve: async () => null, confirmPublicationAuthority });
    await expect(confirmBearerKeyPublicationAuthority(PUBLICATION)).resolves.toBe(MAY_PUBLISH);
    await expect(
      confirmBearerKeyPublicationAuthority({ ...PUBLICATION, credentialId: "key-2" }),
    ).resolves.toBeNull();
    expect(confirmPublicationAuthority.mock.calls[0]?.[0]).toBe(PUBLICATION);
    // The question carries the four ids, the core's transaction and nothing else.
    expect(Object.keys(PUBLICATION).sort()).toEqual([
      "credentialId",
      "db",
      "organizationId",
      "personId",
      "subjectToken",
    ]);
  });

  it("an unbound key publishes with no person in view: { viewerPersonId: null } is an authority, not a refusal", async () => {
    const unbound: BearerKeyPublicationAuthority = { viewerPersonId: null };
    await loadWith({ resolve: async () => null, confirmPublicationAuthority: async () => unbound });
    await expect(confirmBearerKeyPublicationAuthority(PUBLICATION)).resolves.toBe(unbound);
  });

  it("rejects with what the module threw", async () => {
    const failure = new Error("test-ee key store unreachable");
    await loadWith({
      resolve: async () => null,
      confirmPublicationAuthority: async () => {
        throw failure;
      },
    });
    await expect(confirmBearerKeyPublicationAuthority(PUBLICATION)).rejects.toBe(failure);
  });

  it.each([
    ["undefined", undefined, /got undefined/],
    ["true", true, /got boolean/],
    ["an empty object", {}, /keys \[\]/],
    ["an extra member", { viewerPersonId: null, scopes: [] }, /keys \[/],
    ["a numeric person", { viewerPersonId: 1 }, /viewerPersonId is neither/],
  ])(
    "an answer that is %s is a BearerKeyAnswerError, never an authority",
    async (_, answer, detail) => {
      await loadWith({
        resolve: async () => null,
        confirmPublicationAuthority: async () => answer as unknown as BearerKeyPublicationAuthority,
      });
      const error = await confirmBearerKeyPublicationAuthority(PUBLICATION).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(BearerKeyAnswerError);
      expect((error as Error).message).toMatch(detail);
      expect((error as Error).message).toContain("publication question");
    },
  );
});
