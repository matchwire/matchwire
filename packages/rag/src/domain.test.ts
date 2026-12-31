import { describe, expect, it } from "vitest";
import {
  expandSkill,
  normalizeSkill,
  type StructuredExtractor,
  type StructuredProfile,
} from "./domain";

describe("normalizeSkill", () => {
  it("maps an alias to its canonical id", () => {
    expect(normalizeSkill("py")).toBe("python");
    expect(normalizeSkill("Postgres")).toBe("postgresql");
  });

  it("is case- and whitespace-insensitive", () => {
    expect(normalizeSkill("  TypeScript ")).toBe("typescript");
  });

  it("passes an unknown skill through, trimmed and lowercased", () => {
    expect(normalizeSkill("  Rust ")).toBe("rust");
  });
});

describe("expandSkill", () => {
  it("expands a canonical skill to its related skills, deduped and canonical-first", () => {
    expect(expandSkill("python")).toEqual(["python", "django", "fastapi", "flask"]);
  });

  it("normalizes before expanding", () => {
    expect(expandSkill("PY")).toEqual(["python", "django", "fastapi", "flask"]);
  });

  it("yields just the skill itself when unknown", () => {
    expect(expandSkill("rust")).toEqual(["rust"]);
  });
});

describe("StructuredExtractor (contract)", () => {
  it("is implementable against the StructuredProfile schema", async () => {
    const stub: StructuredExtractor = {
      extract: (text) =>
        Promise.resolve<StructuredProfile>({
          skills: [normalizeSkill(text)],
          certifications: [],
        }),
    };
    expect(await stub.extract("py")).toEqual({ skills: ["python"], certifications: [] });
  });
});
