import { describe, expect, it } from "vitest";
import type { WebRouteContribution } from "../slots/web-routes";
import { oneWebRoute } from "../testing";

describe("oneWebRoute", () => {
  it("is the route test-ee-route at the file it was given, and nothing else", () => {
    expect(oneWebRoute("/abs/test-ee-route.tsx")).toStrictEqual({
      id: "test-ee-route",
      path: "test-ee-route",
      file: "/abs/test-ee-route.tsx",
    });
  });

  it("returns a new plain object on every call", () => {
    const one = oneWebRoute("/abs/test-ee-route.tsx");
    const other = oneWebRoute("/abs/test-ee-route.tsx");
    expect(one).not.toBe(other);
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
  });

  it("is an entry of the kind's item type, and takes a shell with a spread", () => {
    const entry: WebRouteContribution = oneWebRoute("/abs/test-ee-route.tsx");
    const inShell: WebRouteContribution = { ...entry, shell: "staff" };
    expect(inShell.shell).toBe("staff");
    expect(entry).not.toHaveProperty("shell");
  });
});
