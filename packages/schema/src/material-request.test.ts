import { describe, expect, it } from "vitest";
import { disclosureSubjectSchema } from "./disclosure-policy";
import { JOB_MATERIAL_KINDS, jobMaterialStageSchema, materialRequirementSchema } from "./job";
import { materialMilestoneSchema } from "./material-disclosure";
import {
  MATERIAL_REQUEST_KINDS,
  MATERIAL_REQUEST_NOTE_MAX_LENGTH,
  MATERIAL_REQUEST_ORIGINS,
  MATERIAL_REQUEST_STATUSES,
  MATERIAL_REQUEST_SUBJECT_KINDS,
  MATERIAL_REQUEST_TRANSITIONS,
  type MaterialRequestStatus,
  canTransitionMaterialRequest,
  fileMaterialRequestInputSchema,
  isMaterialRequestSubjectKind,
  materialRequestOriginSchema,
  materialRequestPageEntrySchema,
  materialRequestResolutionSchema,
  materialRequestSchema,
  materialRequestStatusSchema,
} from "./material-request";

describe("materialRequestOriginSchema / materialRequestResolutionSchema", () => {
  it("accepts exactly the enumerations", () => {
    expect([...MATERIAL_REQUEST_ORIGINS]).toEqual([
      "declaration",
      "adhoc",
      "offer",
      "interview",
      "company_stage",
    ]);
    expect(materialRequestResolutionSchema.options).toEqual(["grant", "delegation"]);
    for (const bad of ["", "manual", "DECLARATION", "adhoc ", "42"]) {
      expect(materialRequestOriginSchema.safeParse(bad).success).toBe(false);
      expect(materialRequestResolutionSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("materialRequestStatusSchema", () => {
  it("accepts exactly the 3 statuses", () => {
    expect(materialRequestStatusSchema.options).toEqual(["open", "fulfilled", "declined"]);
  });

  it("rejects arbitrary strings", () => {
    for (const bad of ["", "pending", "OPEN", "open ", "resolved", "answered", "42"]) {
      expect(materialRequestStatusSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("MATERIAL_REQUEST_TRANSITIONS / canTransitionMaterialRequest", () => {
  it("allows exactly open→fulfilled and open→declined", () => {
    const allowed: Array<[MaterialRequestStatus, MaterialRequestStatus]> = [];
    for (const from of MATERIAL_REQUEST_STATUSES) {
      for (const to of MATERIAL_REQUEST_STATUSES) {
        if (canTransitionMaterialRequest(from, to)) allowed.push([from, to]);
      }
    }
    expect(allowed).toEqual([
      ["open", "fulfilled"],
      ["open", "declined"],
    ]);
  });

  it("nothing leaves a terminal status, and self-transitions never", () => {
    expect(MATERIAL_REQUEST_TRANSITIONS.fulfilled).toEqual([]);
    expect(MATERIAL_REQUEST_TRANSITIONS.declined).toEqual([]);
    for (const status of MATERIAL_REQUEST_STATUSES) {
      expect(canTransitionMaterialRequest(status, status)).toBe(false);
    }
  });
});

describe("kind/stage vocabulary derivation (no second definition)", () => {
  it("the request kinds are JOB_MATERIAL_KINDS ∪ the subject kinds, in that order", () => {
    expect([...MATERIAL_REQUEST_KINDS]).toEqual([
      ...JOB_MATERIAL_KINDS,
      ...MATERIAL_REQUEST_SUBJECT_KINDS,
    ]);
    expect(fileMaterialRequestInputSchema.shape.kind.options).toEqual([...MATERIAL_REQUEST_KINDS]);
    expect(materialRequestSchema.shape.kind.options).toEqual([...MATERIAL_REQUEST_KINDS]);
  });

  it("every subject kind is a disclosure subject — the name and the two contact channels, in that order", () => {
    expect([...MATERIAL_REQUEST_SUBJECT_KINDS]).toEqual(["identity", "email", "phone"]);
    for (const kind of MATERIAL_REQUEST_SUBJECT_KINDS) {
      expect(disclosureSubjectSchema.safeParse(kind).success).toBe(true);
      expect(isMaterialRequestSubjectKind(kind)).toBe(true);
    }
    for (const kind of JOB_MATERIAL_KINDS) {
      expect(isMaterialRequestSubjectKind(kind)).toBe(false);
    }
  });

  it("a posting's declaration vocabulary stays at four kinds — a name is never a submission material", () => {
    expect([...JOB_MATERIAL_KINDS]).toEqual(["work_history", "resume", "portfolio", "other"]);
    expect(
      materialRequirementSchema.safeParse({
        kind: "identity",
        stage: "match",
        necessity: "required",
      }).success,
    ).toBe(false);
  });

  it("the filing input accepts every material kind (detail for other) and a bare subject kind", () => {
    for (const kind of JOB_MATERIAL_KINDS) {
      expect(
        fileMaterialRequestInputSchema.safeParse({
          jobId: "0b8ff1a4-8b70-4d3b-a2c6-0f0c8fbb1180",
          personId: "3f8a9c52-6e0a-4d5f-9b1e-2f4d6a8c0e12",
          kind,
          ...(kind === "other" && { detail: "Reference letter" }),
        }).success,
      ).toBe(true);
    }
    expect(
      fileMaterialRequestInputSchema.safeParse({
        jobId: "0b8ff1a4-8b70-4d3b-a2c6-0f0c8fbb1180",
        personId: "3f8a9c52-6e0a-4d5f-9b1e-2f4d6a8c0e12",
        kind: "certificate",
      }).success,
    ).toBe(false);
    expect(
      fileMaterialRequestInputSchema.safeParse({
        jobId: "0b8ff1a4-8b70-4d3b-a2c6-0f0c8fbb1180",
        personId: "3f8a9c52-6e0a-4d5f-9b1e-2f4d6a8c0e12",
        kind: "identity",
        note: "Please share your name before acceptance",
      }).success,
    ).toBe(true);
    // A subject IS the ask's name: no narrowing detail rides it — every
    // subject kind, the contact channels included.
    for (const kind of MATERIAL_REQUEST_SUBJECT_KINDS) {
      const withDetail = fileMaterialRequestInputSchema.safeParse({
        jobId: "0b8ff1a4-8b70-4d3b-a2c6-0f0c8fbb1180",
        personId: "3f8a9c52-6e0a-4d5f-9b1e-2f4d6a8c0e12",
        kind,
        detail: "Full name",
      });
      expect(withDetail.success, kind).toBe(false);
      expect(
        withDetail.error?.issues.map((issue) => issue.path),
        kind,
      ).toEqual([["detail"]]);
    }
  });

  it("declaration stages come from jobMaterialStageSchema = the milestone vocabulary (the application stage retired)", () => {
    expect(jobMaterialStageSchema.options).toEqual([...materialMilestoneSchema.options]);
  });
});

describe("fileMaterialRequestInputSchema", () => {
  const base = {
    jobId: "0b8ff1a4-8b70-4d3b-a2c6-0f0c8fbb1180",
    personId: "3f8a9c52-6e0a-4d5f-9b1e-2f4d6a8c0e12",
    kind: "resume",
  } as const;

  it("accepts the minimal ask and trims note/detail", () => {
    const parsed = fileMaterialRequestInputSchema.parse(base);
    expect(parsed.detail).toBeUndefined();
    expect(parsed.note).toBeUndefined();
    const noted = fileMaterialRequestInputSchema.parse({
      ...base,
      note: "  Please send the latest version  ",
    });
    expect(noted.note).toBe("Please send the latest version");
    const atCeiling = fileMaterialRequestInputSchema.parse({
      ...base,
      note: "a".repeat(MATERIAL_REQUEST_NOTE_MAX_LENGTH),
    });
    expect(atCeiling.note).toHaveLength(MATERIAL_REQUEST_NOTE_MAX_LENGTH);
  });

  it('kind "other" requires detail, with the machine-readable discriminator', () => {
    const refused = fileMaterialRequestInputSchema.safeParse({ ...base, kind: "other" });
    expect(refused.success).toBe(false);
    if (!refused.success) {
      const issue = refused.error.issues.find((entry) => entry.path.join(".") === "detail");
      expect(issue).toBeDefined();
      expect((issue as { params?: { requiredDetail?: boolean } }).params?.requiredDetail).toBe(
        true,
      );
    }
    expect(
      fileMaterialRequestInputSchema.safeParse({
        ...base,
        kind: "other",
        detail: "Reference letter",
      }).success,
    ).toBe(true);
  });

  it("rejects an empty/whitespace note or detail, and a note over the ceiling", () => {
    expect(fileMaterialRequestInputSchema.safeParse({ ...base, note: "" }).success).toBe(false);
    expect(fileMaterialRequestInputSchema.safeParse({ ...base, note: "   " }).success).toBe(false);
    expect(fileMaterialRequestInputSchema.safeParse({ ...base, detail: " " }).success).toBe(false);
    expect(
      fileMaterialRequestInputSchema.safeParse({
        ...base,
        note: "a".repeat(MATERIAL_REQUEST_NOTE_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it("rejects a non-uuid ref and unknown keys (strict object)", () => {
    expect(fileMaterialRequestInputSchema.safeParse({ ...base, jobId: "not-a-uuid" }).success).toBe(
      false,
    );
    expect(fileMaterialRequestInputSchema.safeParse({ ...base, stage: "match" }).success).toBe(
      false,
    );
  });
});

describe("the resolved material on the read contracts", () => {
  const row = {
    id: "88888888-8888-4888-8888-888888888888",
    jobId: "88888888-8888-4888-8888-888888888801",
    agreementId: null,
    origin: "adhoc",
    kind: "resume",
    detail: null,
    stage: null,
    note: null,
    status: "fulfilled",
    resolution: "grant",
    declinedNote: null,
    resolvedMaterialId: "88888888-8888-4888-8888-888888888802",
    createdAt: "2026-08-01T09:00:00.000Z",
    resolvedAt: "2026-08-02T09:00:00.000Z",
  };

  it("materialRequestSchema requires resolvedMaterialId (uuid or null) and refuses its absence", () => {
    expect(materialRequestSchema.safeParse(row).success).toBe(true);
    expect(materialRequestSchema.safeParse({ ...row, resolvedMaterialId: null }).success).toBe(
      true,
    );
    const { resolvedMaterialId: _id, ...missing } = row;
    expect(materialRequestSchema.safeParse(missing).success).toBe(false);
    expect(materialRequestSchema.safeParse({ ...row, resolvedMaterialId: "x" }).success).toBe(
      false,
    );
    // The label is the page entry's display facet, never the shared row's.
    expect(materialRequestSchema.safeParse({ ...row, resolvedMaterialLabel: "a" }).success).toBe(
      false,
    );
  });

  it("materialRequestPageEntrySchema requires resolvedMaterialLabel (string or null) and refuses its absence", () => {
    const entry = { ...row, organizationName: "Hiring Ltd.", jobTitle: "Founding Engineer" };
    expect(
      materialRequestPageEntrySchema.safeParse({ ...entry, resolvedMaterialLabel: "Material.pdf" })
        .success,
    ).toBe(true);
    expect(
      materialRequestPageEntrySchema.safeParse({ ...entry, resolvedMaterialLabel: null }).success,
    ).toBe(true);
    expect(materialRequestPageEntrySchema.safeParse(entry).success).toBe(false);
  });
});

describe("the seat on the read contracts (ADR-0229)", () => {
  const onJob = {
    id: "99999999-9999-4999-8999-999999999999",
    jobId: "99999999-9999-4999-8999-999999999901",
    agreementId: null,
    origin: "adhoc",
    kind: "resume",
    detail: null,
    stage: null,
    note: null,
    status: "open",
    resolution: null,
    declinedNote: null,
    resolvedMaterialId: null,
    createdAt: "2026-08-01T09:00:00.000Z",
    resolvedAt: null,
  };
  const onAgreement = {
    ...onJob,
    jobId: null,
    agreementId: "99999999-9999-4999-8999-999999999902",
    origin: "offer",
    kind: "identity",
  };

  it("materialRequestSchema carries the seat — {jobId, agreementId: null} or {jobId: null, agreementId} — and refuses a missing agreementId", () => {
    expect(materialRequestSchema.safeParse(onJob).success).toBe(true);
    expect(materialRequestSchema.safeParse(onAgreement).success).toBe(true);
    const { agreementId: _agreementId, ...missing } = onJob;
    expect(materialRequestSchema.safeParse(missing).success).toBe(false);
    expect(materialRequestSchema.safeParse({ ...onAgreement, agreementId: "x" }).success).toBe(
      false,
    );
    // Exactly one of the two is the row's CHECK (material_requests_seat_check),
    // not the contract's: the describe states it and the readers pin it.
    expect(materialRequestSchema.shape.jobId.safeParse(null).success).toBe(true);
    expect(materialRequestSchema.shape.agreementId.safeParse(null).success).toBe(true);
  });

  it("materialRequestPageEntrySchema takes a null jobTitle on the agreed terms and still requires it", () => {
    const facets = { organizationName: "Hiring Ltd.", resolvedMaterialLabel: null };
    expect(
      materialRequestPageEntrySchema.safeParse({
        ...onJob,
        ...facets,
        jobTitle: "Founding Engineer",
      }).success,
    ).toBe(true);
    expect(
      materialRequestPageEntrySchema.safeParse({ ...onAgreement, ...facets, jobTitle: null })
        .success,
    ).toBe(true);
    expect(materialRequestPageEntrySchema.safeParse({ ...onAgreement, ...facets }).success).toBe(
      false,
    );
  });
});
