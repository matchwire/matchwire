import { describe, expect, it } from "vitest";
import {
  addOrgMemberInputSchema,
  createStaffInvitationInputSchema,
  ORG_MEMBER_ROLES,
  orgMemberRoleSchema,
} from "./org-membership";

/**
 * The locked role vocabulary is asserted independently from the implementation.
 */
describe("orgMemberRoleSchema", () => {
  it("locks exactly the Stage1 roles with admin first", () => {
    expect(ORG_MEMBER_ROLES).toEqual(["admin", "member", "evaluator"]);
  });

  it.each(ORG_MEMBER_ROLES)("accepts %s", (role) => {
    expect(orgMemberRoleSchema.parse(role)).toBe(role);
  });

  it.each(["owner", "recruiter", "ADMIN", "", " admin", 1, null, undefined])(
    "rejects %j (values outside the vocabulary never validate)",
    (value) => {
      expect(orgMemberRoleSchema.safeParse(value).success).toBe(false);
    },
  );
});

describe("strict input gates", () => {
  it("addOrgMemberInputSchema rejects unknown keys", () => {
    const valid = { email: "a@example.com", name: "A", role: "member" };
    expect(addOrgMemberInputSchema.parse(valid)).toEqual(valid);
    expect(addOrgMemberInputSchema.safeParse({ ...valid, isAdmin: true }).success).toBe(false);
  });

  it("createStaffInvitationInputSchema rejects unknown keys", () => {
    const valid = {
      email: "a@example.com",
      role: "admin",
      invitedByPersonId: "00000000-0000-4000-8000-000000000001",
    };
    expect(createStaffInvitationInputSchema.parse(valid)).toEqual(valid);
    expect(
      createStaffInvitationInputSchema.safeParse({ ...valid, organizationId: "t" }).success,
    ).toBe(false);
  });
});
