import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { afterEach, expect, it, vi } from "vitest";
import { qualityValidator } from "./testing/quality-validator";

afterEach(() => vi.restoreAllMocks());

const schema = (type: "string" | "number") => ({
  type: "object" as const,
  properties: { value: { type } },
  required: ["value"],
});

it("compiles a schema once, however often a client lists the tool that carries it", () => {
  const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator");
  for (let listed = 0; listed < 3; listed++) {
    expect(qualityValidator.getValidator(schema("string"))({ value: "a" }).valid).toBe(true);
    expect(qualityValidator.getValidator(schema("string"))({ value: 1 }).valid).toBe(false);
  }
  expect(compile).toHaveBeenCalledTimes(1);
});

it("gives a schema that differs in one word a verdict of its own", () => {
  const text = qualityValidator.getValidator(schema("string"));
  const number = qualityValidator.getValidator(schema("number"));
  expect([text({ value: 1 }).valid, number({ value: 1 }).valid]).toEqual([false, true]);
  const refused = text({ value: 1 });
  expect(refused.errorMessage).toContain("must be string");
});
