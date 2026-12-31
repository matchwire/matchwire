import { DISCLOSURE_POLICY_DEFAULTS } from "@matchwire/schema";
import { expect, it } from "vitest";
import { previewForCompany } from "./interest-preview.server";

const policies = { identity: "on_match", email: "on_match", phone: "on_match" } as const;
const facts = {
  channels: { email: "candidate@example.org", phone: null },
  shares: [],
  materials: [],
  history: [],
};
const file = { materialId: "1", label: "CV", policy: "private" } as const;
const grant = {
  materialId: "1",
  kind: "company_granted",
  granteeOrganizationId: "a",
  endTrigger: null,
} as const;
const granted = {
  ...facts,
  materials: [file],
  history: [grant],
  shares: [{ organizationId: "a", subject: "email" as const }],
};

it("checks each eligible channel even when the name is stopped", () => {
  expect(previewForCompany("a", policies, "withdrawn", facts)).toEqual({
    name: "stopped",
    email: "opens",
    phone: "unavailable",
    documents: [],
  });
  expect(
    previewForCompany("b", { ...policies, identity: "private" }, "none", {
      ...granted,
      channels: { email: null, phone: "+12025550123" },
    }),
  ).toMatchObject({
    name: "private",
    email: "unavailable",
    phone: "opens",
    documents: [{ access: "private" }],
  });
});

it("preserves grants under stricter settings and waits for the full profile", () => {
  const strict = { identity: "private", email: "private", phone: "private" } as const;
  expect(previewForCompany("a", strict, "full", granted)).toMatchObject({
    name: "open",
    email: "open",
    documents: [{ access: "open" }],
  });
  expect(
    previewForCompany("a", strict, "none", { ...granted, channels: { email: null, phone: null } }),
  ).toMatchObject({
    name: "private",
    email: "grantedUnavailable",
    documents: [{ access: "deferred" }],
  });
  expect(previewForCompany("a", policies, "none", granted)).toMatchObject({
    name: "opens",
    documents: [{ access: "opens" }],
  });
});

it("honors the latest stop per document and company and only reopens at an eligible stage", () => {
  const stop = { ...grant, kind: "company_withdrawn" as const };
  const materials = ["1", "2", "3", "4"].map((materialId) => ({
    ...file,
    materialId,
    policy: "on_match" as const,
  }));
  const data = {
    ...facts,
    materials: [...materials, { ...file, materialId: "5", policy: "on_scheduling" as const }],
    history: [
      stop,
      grant,
      { ...stop, materialId: "2", endTrigger: "engagement_ended" as const },
      { ...stop, materialId: "3", granteeOrganizationId: "b" },
    ],
  };
  const preview = previewForCompany("a", DISCLOSURE_POLICY_DEFAULTS, "none", data);
  expect(preview.documents?.map((row) => row.access)).toEqual([
    "stopped",
    "opens",
    "opens",
    "opens",
    "private",
  ]);
  expect(previewForCompany("a", policies, "withdrawn", data).documents?.[1]?.access).toBe(
    "private",
  );
});

it("does not substitute defaults for missing records", () => {
  expect(
    previewForCompany("a", null, undefined, { ...granted, shares: null, history: null }),
  ).toMatchObject({
    name: "unknown",
    email: "unknown",
    phone: "unknown",
    documents: [{ access: "unknown" }],
  });
  expect(previewForCompany("a", policies, undefined, { ...facts, materials: null })).toMatchObject({
    name: "unknown",
    documents: null,
  });
});
