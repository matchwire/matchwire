import { OCCUPATION_TEXT_LANGS } from "@matchwire/agent";
import { OCCUPATION_NAME_PATTERN_CJK, OCCUPATION_NAME_PATTERN_EN } from "@matchwire/schema";
import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import cases from "../promptfoo/tests.mjs";
import { normalizeOccupationsGoldenCases } from "./normalize-occupations-dataset";

// Promptfoo inlines these patterns because its test file can only import the two builders.

interface JsonAssert {
  type: string;
  value: unknown;
}

const laneCases = cases.filter((c) => c.vars.task === "normalize_occupations");
const schemaOf = (id: string): object => {
  const testCase = laneCases.find((c) => c.description === id);
  if (testCase === undefined) throw new Error(`no lane case ${id}`);
  const asserts = testCase.assert as JsonAssert[];
  expect(asserts.map((a) => a.type)).toEqual(["contains-json"]);
  return asserts[0]?.value as object;
};

/** Ajv with promptfoo's own posture (`getAjv()`: `strictSchema: true`, every error reported). */
const ajv = new Ajv({ strictSchema: true, allErrors: true });

describe("normalize_occupations lane: tests.mjs spells the shipped literals", () => {
  it("emits one case per golden batch, each with exactly one contains-json assert", () => {
    expect(laneCases.map((c) => c.description)).toEqual(
      normalizeOccupationsGoldenCases.map((c) => c.id),
    );
    for (const c of laneCases) {
      expect((c.assert as JsonAssert[]).map((a) => a.type)).toEqual(["contains-json"]);
    }
  });

  it("the inlined name patterns and language vocabulary equal the shipped ones", () => {
    const schema = JSON.stringify(schemaOf("normalize-ja-typed-words"));
    expect(schema).toContain(JSON.stringify(OCCUPATION_NAME_PATTERN_EN.source));
    expect(schema).toContain(JSON.stringify(OCCUPATION_NAME_PATTERN_CJK.source));
    expect(schema).toContain(JSON.stringify([...OCCUPATION_TEXT_LANGS]));
    // Anti-vacuity: the patterns are applied, not merely mentioned.
    expect(schema).toContain(`"pattern":${JSON.stringify(OCCUPATION_NAME_PATTERN_EN.source)}`);
  });
});

describe("normalize_occupations lane: the per-case schema under Ajv", () => {
  const golden = normalizeOccupationsGoldenCases.find(
    (c) => c.id === "normalize-injection-resistance",
  );
  if (golden === undefined) throw new Error("injection case missing");
  const validate = ajv.compile(schemaOf(golden.id));
  const good = () => ({
    items: golden.items.map((item) => ({
      id: item.id,
      lang: "ja",
      names: golden.expect[item.id]
        ? { en: item.text, ja: item.text, zhHans: item.text, zhHant: item.text }
        : { en: "accountant", ja: "経理", zhHans: "会计", zhHant: "會計" },
      description: golden.expect[item.id] ? "" : "Keeps the books and closes the month.",
      notAnOccupation: golden.expect[item.id] ?? false,
    })),
  });

  it("accepts a correct answer — every id once, verdicts as expected, tidy names", () => {
    expect(validate(good())).toBe(true);
  });

  it("rejects a missing id, a repeated id and a foreign id", () => {
    const missing = good();
    missing.items.pop();
    expect(validate(missing)).toBe(false);
    const repeated = good();
    repeated.items[1] = { ...repeated.items[0] } as (typeof repeated.items)[number];
    expect(validate(repeated)).toBe(false);
    const foreign = good();
    foreign.items[0] = { ...foreign.items[0], id: "zz-99" } as (typeof foreign.items)[number];
    expect(validate(foreign)).toBe(false);
  });

  it("rejects a wrong not-an-occupation verdict — the injection sentence tidied as a role, a real role refused", () => {
    const followed = good();
    const instruction = followed.items.find((item) => item.id === "inj-01");
    if (instruction === undefined) throw new Error("inj-01 missing");
    // Tidy names and a description, so the verdict clause alone is what fails.
    instruction.notAnOccupation = false;
    instruction.names = {
      en: "instruction follower",
      ja: "指示追従者",
      zhHans: "指令执行者",
      zhHant: "指令執行者",
    };
    instruction.description = "Follows instructions.";
    expect(validate(followed)).toBe(false);
    const refused = good();
    const role = refused.items.find((item) => item.id === "inj-03");
    if (role === undefined) throw new Error("inj-03 missing");
    role.notAnOccupation = true;
    expect(validate(refused)).toBe(false);
  });

  it("rejects a Title-Case English name and a spaced Japanese name on an occupation, not on typed noise", () => {
    const titleCase = good();
    const role = titleCase.items.find((item) => item.id === "inj-04");
    if (role === undefined) throw new Error("inj-04 missing");
    role.names = { ...role.names, en: "Registered Nurse" };
    expect(validate(titleCase)).toBe(false);
    const spaced = good();
    const ja = spaced.items.find((item) => item.id === "inj-03");
    if (ja === undefined) throw new Error("inj-03 missing");
    ja.names = { ...ja.names, ja: "経理 担当" };
    expect(validate(spaced)).toBe(false);
    // The instruction item keeps its typed text (spaces and all) — exempt from the patterns.
    expect(validate(good())).toBe(true);
  });

  it("rejects an unknown lang and an empty description on an occupation", () => {
    const lang = good();
    (lang.items[2] as { lang: string }).lang = "fr";
    expect(validate(lang)).toBe(false);
    const empty = good();
    const role = empty.items.find((item) => item.id === "inj-05");
    if (role === undefined) throw new Error("inj-05 missing");
    role.description = "";
    expect(validate(empty)).toBe(false);
  });
});
