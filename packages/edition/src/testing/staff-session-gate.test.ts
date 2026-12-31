import { afterEach, describe, expect, it } from "vitest";
import { editionMetadataSlot } from "../slots/metadata";
import {
  allowsNonSsoStaffSession,
  type StaffNonSsoSessionAnswer,
  staffNonSsoSessionGateSlot,
} from "../slots/staff-session-gate";
import { loadInlineEdition, oneStaffSessionGate, resetEditionState } from "../testing";

const METADATA = { name: "@matchwire/testing-staff-session-gate-test", version: "0.0.1" };
const REFUSED: StaffNonSsoSessionAnswer = {
  allowed: false,
  refusal: { code: "test_ee_gate_refused" },
};

afterEach(() => {
  resetEditionState();
});

describe("oneStaffSessionGate", () => {
  it("is a plain object with the one member and an empty call log", () => {
    const fake = oneStaffSessionGate(() => ({ allowed: true }));
    expect(Object.getPrototypeOf(fake)).toBe(Object.prototype);
    expect(Object.keys(fake).sort()).toEqual(["allowNonSsoIssuance", "calls"]);
    expect(fake.calls).toEqual([]);
  });

  it("registered: the reader returns decide's answer and the question is logged as given", async () => {
    const fake = oneStaffSessionGate((question) =>
      question.organizationId === "org-2" ? REFUSED : { allowed: true },
    );
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(staffNonSsoSessionGateSlot, fake);
    });
    const allowed = { organizationId: "org-1" };
    const refused = { organizationId: "org-2" };
    await expect(allowsNonSsoStaffSession(allowed)).resolves.toEqual({ allowed: true });
    await expect(allowsNonSsoStaffSession(refused)).resolves.toBe(REFUSED);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]).toBe(allowed);
    expect(fake.calls[1]).toBe(refused);
  });

  it("returns a new object with its own call log on every call", async () => {
    const one = oneStaffSessionGate(() => ({ allowed: true }));
    const two = oneStaffSessionGate(() => ({ allowed: true }));
    expect(one).not.toBe(two);
    await one.allowNonSsoIssuance({ organizationId: "org-1" });
    expect(one.calls).toHaveLength(1);
    expect(two.calls).toHaveLength(0);
  });
});
