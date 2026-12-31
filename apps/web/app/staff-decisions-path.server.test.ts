import { describe, expect, it } from "vitest";
import { isStaffDecisionsRequest } from "./staff-decisions-path.server";

const at = (path: string) => isStaffDecisionsRequest(new Request(`https://app.example${path}`));

describe("isStaffDecisionsRequest (D-126)", () => {
  it("routes /org/decisions and its descendants to recruiting staff", () => {
    expect(at("/org/decisions")).toBe(true);
    expect(at("/org/decisions?realm=candidate")).toBe(true);
    expect(at("/org/decisions/advance/0b1c")).toBe(true);
    expect(at("/org/decisions/frame/salary")).toBe(true);
  });

  it("uses the document path even for .data requests", () => {
    expect(at("/org/decisions.data?_routes=routes%2Forg-decisions")).toBe(true);
    expect(
      at("/org/decisions/advance/0b1c.data?_panel=1&_routes=routes%2Forg-decision-detail"),
    ).toBe(true);
  });

  it("excludes /decisions, unrelated paths with a common prefix and /org", () => {
    expect(at("/decisions")).toBe(false);
    expect(at("/decisions/advance/0b1c")).toBe(false);
    expect(at("/decisions.data?_routes=routes%2Fdecisions")).toBe(false);
    expect(at("/org/decisionsx")).toBe(false);
    expect(at("/org/decisionsx.data")).toBe(false);
    expect(at("/org")).toBe(false);
    expect(at("/org/ready")).toBe(false);
  });
});
