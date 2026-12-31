import { describe, expect, it } from "vitest";
import { parseInviteCsv } from "./invite-csv";

const ROLE_BY_LABEL = {
  Administrator: "admin",
  Teammate: "member",
  Reviewer: "evaluator",
} as const;

describe("parseInviteCsv", () => {
  it("parses email,role rows — display labels AND enum values both accepted, header row skipped", () => {
    const result = parseInviteCsv(
      [
        "Address,Role",
        "a@example.com,Teammate",
        "b@example.com,admin",
        " c@example.com , Reviewer ",
      ].join("\n"),
      ROLE_BY_LABEL,
      ["Address"],
    );
    expect(result.entries).toEqual([
      { email: "a@example.com", role: "member" },
      { email: "b@example.com", role: "admin" },
      { email: "c@example.com", role: "evaluator" },
    ]);
    expect(result.errors).toEqual([]);
  });

  it("reports invalid emails, unknown roles, and missing role cells with their line numbers — and excludes them", () => {
    const result = parseInviteCsv(
      [
        "not-an-email,Teammate",
        "ok@example.com,Owner",
        "bare@example.com",
        "",
        "d@example.com,member",
      ].join("\n"),
      ROLE_BY_LABEL,
    );
    expect(result.entries).toEqual([{ email: "d@example.com", role: "member" }]);
    expect(result.errors).toEqual([
      { line: 1, raw: "not-an-email,Teammate", reason: "invalid_email" },
      { line: 2, raw: "ok@example.com,Owner", reason: "invalid_role" },
      { line: 3, raw: "bare@example.com", reason: "missing_role" },
    ]);
  });

  it("a first data line that is a real email is NOT eaten as a header", () => {
    const result = parseInviteCsv("first@example.com,member", ROLE_BY_LABEL);
    expect(result.entries).toEqual([{ email: "first@example.com", role: "member" }]);
  });
});
