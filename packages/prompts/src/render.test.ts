import { describe, expect, it } from "vitest";
import { renderPrompt } from "./render";

describe("renderPrompt", () => {
  it("substitutes variables", () => {
    expect(renderPrompt("Hi {{ name }}!", { name: "Aoi" })).toBe("Hi Aoi!");
  });

  it("throws on a missing variable", () => {
    expect(() => renderPrompt("Hi {{name}}", {})).toThrow(/missing variable "name"/);
  });
});
