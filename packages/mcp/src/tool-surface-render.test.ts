import { describe, expect, it } from "vitest";
import { renderToolSurface } from "./tool-surface";

const LISTED = {
  name: "example_tool",
  title: "Example",
  description: "An example.",
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
  outputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

describe("renderToolSurface", () => {
  it("renders the six listed fields in one fixed order, whatever order the entry carries them in", () => {
    const shuffled = {
      annotations: LISTED.annotations,
      outputSchema: LISTED.outputSchema,
      inputSchema: LISTED.inputSchema,
      description: LISTED.description,
      title: LISTED.title,
      name: LISTED.name,
    };
    const rendered = renderToolSurface(shuffled);
    expect(Object.keys(JSON.parse(rendered) as object)).toEqual([
      "name",
      "title",
      "description",
      "inputSchema",
      "outputSchema",
      "annotations",
    ]);
    expect(rendered).toBe(renderToolSurface(LISTED));
  });

  it("is two-space JSON of exactly those fields, ending in one newline", () => {
    expect(renderToolSurface(LISTED)).toBe(`${JSON.stringify(LISTED, null, 2)}\n`);
  });

  it("leaves out every other field the listed entry carries", () => {
    const withExtras = {
      ...LISTED,
      execution: { taskSupport: "forbidden" },
      _meta: { internal: true },
      scope: "profile",
    };
    expect(renderToolSurface(withExtras)).toBe(renderToolSurface(LISTED));
  });

  it("a field the entry does not carry is left out rather than written as null", () => {
    const rendered = renderToolSurface({ name: "bare_tool", inputSchema: { type: "object" } });
    expect(JSON.parse(rendered)).toEqual({ name: "bare_tool", inputSchema: { type: "object" } });
  });
});
