import { afterEach, describe, expect, it } from "vitest";
import {
  type BearerKeyResolution,
  bearerKeyExtensionSlot,
  confirmBearerKeyPublicationAuthority,
  resolveBearerKey,
} from "../slots/bearer-key";
import { editionMetadataSlot } from "../slots/metadata";
import { loadInlineEdition, oneBearerKeyExtension, resetEditionState } from "../testing";

const METADATA = { name: "@matchwire/testing-bearer-key-test", version: "0.0.1" };
const RESOLVED: BearerKeyResolution = {
  organizationId: "org-1",
  subjectToken: "subject-1",
  scopes: ["*"],
  personId: null,
  credentialId: "key-1",
};

afterEach(() => {
  resetEditionState();
});

describe("oneBearerKeyExtension", () => {
  it("is a plain object with the two members and two empty call logs", () => {
    const fake = oneBearerKeyExtension(() => null);
    expect(Object.getPrototypeOf(fake)).toBe(Object.prototype);
    expect(Object.keys(fake).sort()).toEqual([
      "calls",
      "confirmPublicationAuthority",
      "publicationCalls",
      "resolve",
    ]);
    expect(fake.calls).toEqual([]);
    expect(fake.publicationCalls).toEqual([]);
  });

  it("registered: the publication reader returns the second function's answer, null when it was left out, and logs the question as given", async () => {
    const question = {
      credentialId: "key-1",
      organizationId: "org-1",
      personId: "person-1",
      subjectToken: "subject-1",
      db: {},
    };
    const refusing = oneBearerKeyExtension(() => null);
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(bearerKeyExtensionSlot, refusing);
    });
    await expect(confirmBearerKeyPublicationAuthority(question)).resolves.toBeNull();
    expect(refusing.publicationCalls[0]).toBe(question);
    const granting = oneBearerKeyExtension(
      () => null,
      ({ personId }) => ({ viewerPersonId: personId }),
    );
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(bearerKeyExtensionSlot, granting);
    });
    await expect(confirmBearerKeyPublicationAuthority(question)).resolves.toEqual({
      viewerPersonId: "person-1",
    });
    expect(granting.publicationCalls).toEqual([question]);
    expect(granting.calls).toEqual([]);
  });

  it("registered: the reader returns resolve's answer, synchronous or not, and the question is logged as given", async () => {
    const fake = oneBearerKeyExtension(({ secret }) =>
      secret === "known" ? RESOLVED : secret === "later" ? Promise.resolve(RESOLVED) : null,
    );
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(bearerKeyExtensionSlot, fake);
    });
    await expect(resolveBearerKey("known")).resolves.toBe(RESOLVED);
    await expect(resolveBearerKey("later")).resolves.toBe(RESOLVED);
    await expect(resolveBearerKey("unknown")).resolves.toBeNull();
    expect(fake.calls).toEqual([{ secret: "known" }, { secret: "later" }, { secret: "unknown" }]);
  });

  it("returns a new object with its own call log on every call", async () => {
    const one = oneBearerKeyExtension(() => null);
    const two = oneBearerKeyExtension(() => null);
    expect(one).not.toBe(two);
    await one.resolve({ secret: "s" });
    expect(one.calls).toHaveLength(1);
    expect(two.calls).toHaveLength(0);
  });
});
