import { describe, expect, it } from "vitest";
import { JOB_STAFF_ROLES, jobPeopleSchema, saveJobPeopleInputSchema } from "./job-staff";

const owner = "11111111-1111-4111-8111-111111111111";
const interviewer = "22222222-2222-4222-8222-222222222222";

describe("JOB_STAFF_ROLES", () => {
  it("is the two-role vocabulary", () => {
    expect(JOB_STAFF_ROLES).toEqual(["owner", "interviewer"]);
  });
});

describe("saveJobPeopleInputSchema", () => {
  it("parses the full two-role assignment", () => {
    expect(
      saveJobPeopleInputSchema.parse({
        owners: [owner],
        interviewers: [interviewer],
      }),
    ).toEqual({ owners: [owner], interviewers: [interviewer] });
  });

  it("rejects empty owners", () => {
    expect(() => saveJobPeopleInputSchema.parse({ owners: [], interviewers: [] })).toThrow();
  });

  it("allows empty interviewers", () => {
    expect(
      saveJobPeopleInputSchema.parse({
        owners: [owner],
        interviewers: [],
      }),
    ).toEqual({ owners: [owner], interviewers: [] });
  });

  it("rejects a duplicate within owners", () => {
    expect(() =>
      saveJobPeopleInputSchema.parse({
        owners: [owner, owner],
        interviewers: [],
      }),
    ).toThrow();
  });

  it("rejects a duplicate within interviewers", () => {
    expect(() =>
      saveJobPeopleInputSchema.parse({
        owners: [owner],
        interviewers: [interviewer, interviewer],
      }),
    ).toThrow();
  });

  it("permits owners to serve as interviewers", () => {
    expect(
      saveJobPeopleInputSchema.parse({
        owners: [owner],
        interviewers: [owner],
      }),
    ).toEqual({ owners: [owner], interviewers: [owner] });
  });

  it("rejects unknown keys (strict)", () => {
    expect(Object.keys(saveJobPeopleInputSchema.shape).sort()).toEqual(["interviewers", "owners"]);
    expect(() =>
      saveJobPeopleInputSchema.parse({
        owners: [owner],
        interviewers: [],
        position: 1,
      }),
    ).toThrow();
    expect(() =>
      saveJobPeopleInputSchema.parse({
        owners: [owner],
        interviewers: [],
        extraPersonId: owner,
      }),
    ).toThrow();
  });

  it("rejects non-uuid person ids", () => {
    expect(() =>
      saveJobPeopleInputSchema.parse({
        owners: ["not-a-uuid"],
        interviewers: [],
      }),
    ).toThrow();
  });
});

describe("jobPeopleSchema", () => {
  it("parses the named read shape and the empty shape", () => {
    expect(
      jobPeopleSchema.parse({
        owners: [{ personId: owner, name: "Smith" }],
        interviewers: [{ personId: interviewer, name: "Sato" }],
      }),
    ).toEqual({
      owners: [{ personId: owner, name: "Smith" }],
      interviewers: [{ personId: interviewer, name: "Sato" }],
    });
    expect(jobPeopleSchema.parse({ owners: [], interviewers: [] })).toEqual({
      owners: [],
      interviewers: [],
    });
  });

  it("rejects unknown keys on assigned persons (strict)", () => {
    expect(() =>
      jobPeopleSchema.parse({
        owners: [{ personId: owner, name: "Smith", subjectToken: owner }],
        interviewers: [],
      }),
    ).toThrow();
  });

  it("rejects an unknown key even when its value is null", () => {
    expect(() =>
      jobPeopleSchema.parse({
        owners: [],
        interviewers: [],
        extraPersonId: null,
      }),
    ).toThrow();
  });
});
