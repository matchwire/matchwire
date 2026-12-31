import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEdition } from "../loader";
import { loadInlineEdition, resetEditionState } from "../testing";
import { editionMetadataSlot } from "./metadata";
import {
  allowsNonSsoStaffSession,
  type StaffNonSsoSessionAnswer,
  type StaffNonSsoSessionGate,
  type StaffNonSsoSessionQuestion,
  staffNonSsoSessionGateSlot,
} from "./staff-session-gate";

const METADATA = { name: "@matchwire/slots-staff-session-gate-test", version: "0.0.1" };
const REFUSED: StaffNonSsoSessionAnswer = {
  allowed: false,
  refusal: { code: "test_ee_gate_refused" },
};

async function loadWith(gate: StaffNonSsoSessionGate): Promise<void> {
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(staffNonSsoSessionGateSlot, gate);
  });
}

afterEach(() => {
  resetEditionState();
});

describe("staffNonSsoSessionGateSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(staffNonSsoSessionGateSlot.id).toBe("staff-non-sso-session-gate");
    expect(staffNonSsoSessionGateSlot.key).toBe(
      Symbol.for("matchwire.edition.slot:staff-non-sso-session-gate"),
    );
  });
});

describe("the gate type — what a slot accepts at compile time", () => {
  it("an implementation may need less than the question, never more", () => {
    const gate: StaffNonSsoSessionGate = {
      // @ts-expect-error — the slot hands over the question only; an implementation cannot require more.
      allowNonSsoIssuance: async (
        question: StaffNonSsoSessionQuestion & { readonly role: string },
      ) => (question.role === "admin" ? { allowed: true } : REFUSED),
    };
    const needsLess: StaffNonSsoSessionGate = {
      allowNonSsoIssuance: async () => ({ allowed: true }),
    };
    void gate;
    void needsLess;
  });
});

describe("allowsNonSsoStaffSession — community allows", () => {
  it("answers allow without consulting anything", async () => {
    await loadEdition({ env: {} });
    await expect(allowsNonSsoStaffSession({ organizationId: "org-1" })).resolves.toEqual({
      allowed: true,
    });
  });
});

describe("allowsNonSsoStaffSession — a registered module answers", () => {
  it("hands the question over as given and the answer back as given", async () => {
    const allowNonSsoIssuance = vi.fn(async (question: StaffNonSsoSessionQuestion) =>
      question.organizationId === "org-2" ? REFUSED : ({ allowed: true } as const),
    );
    await loadWith({ allowNonSsoIssuance });
    const question = { organizationId: "org-2" };
    await expect(allowsNonSsoStaffSession(question)).resolves.toBe(REFUSED);
    await expect(allowsNonSsoStaffSession({ organizationId: "org-1" })).resolves.toEqual({
      allowed: true,
    });
    expect(allowNonSsoIssuance).toHaveBeenCalledTimes(2);
    expect(allowNonSsoIssuance.mock.calls[0]?.[0]).toBe(question);
  });

  it("rejects with what the module threw — the reader holds no rule of its own", async () => {
    const failure = new Error("test-ee gate failed");
    await loadWith({
      allowNonSsoIssuance: async () => {
        throw failure;
      },
    });
    await expect(allowsNonSsoStaffSession({ organizationId: "org-1" })).rejects.toBe(failure);
  });
});
