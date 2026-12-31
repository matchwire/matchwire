import { parse, TYPE } from "@formatjs/icu-messageformat-parser";
import { SUPPORTED_LOCALES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  HOST_REFUSAL_CATALOG,
  HOST_REFUSAL_REASONS,
  type HostRefusal,
  hostRefusalCatalogKey,
  renderHostRefusal,
} from "./host-refusal-text";
import { hostRefusalBodySchema, TOOL_ERROR_CODES } from "./tool-error-envelope";

/** One refusal of every kind the host writes, with the details its sentence takes. */
const REFUSALS: readonly HostRefusal[] = [
  { code: "forbidden", reason: "unauthenticated" },
  { code: "unavailable", reason: "auth_unavailable" },
  { code: "unavailable", reason: "rate_limited", details: { retryAfterSeconds: 42 } },
  { code: "forbidden", reason: "origin_not_allowed" },
  { code: "refused", reason: "method_not_allowed", details: { allow: "POST" } },
  { code: "forbidden", reason: "insufficient_scope", details: { requiredScope: "posting:read" } },
  { code: "refused", reason: "malformed_json" },
  { code: "refused", reason: "payload_too_large" },
  { code: "refused", reason: "unsupported_media_type" },
  { code: "refused", reason: "malformed_body" },
  { code: "internal" },
];

function argumentNames(message: string): string[] {
  const names = new Set<string>();
  function visit(elements: ReturnType<typeof parse>) {
    for (const element of elements) {
      if (element.type === TYPE.literal || element.type === TYPE.pound) continue;
      if (element.type === TYPE.tag) {
        visit(element.children);
        continue;
      }
      names.add(element.value);
      if (element.type === TYPE.select || element.type === TYPE.plural) {
        for (const option of Object.values(element.options)) visit(option.value);
      }
    }
  }
  visit(parse(message));
  return [...names].sort();
}

describe("the host's refusal catalogs", () => {
  const expectedKeys = [
    ...HOST_REFUSAL_REASONS.map((reason) => `reason.${reason}`),
    "error.internal",
  ].sort();

  it("the sample above holds one refusal for every reason and the one without a reason", () => {
    expect(REFUSALS.map(hostRefusalCatalogKey).sort()).toEqual(expectedKeys);
    expect(Object.keys(HOST_REFUSAL_CATALOG).sort()).toEqual([...SUPPORTED_LOCALES].sort());
  });

  it.each(SUPPORTED_LOCALES)("%s holds exactly one sentence for each of them", (locale) => {
    const catalog: Record<string, string> = HOST_REFUSAL_CATALOG[locale];
    expect(Object.keys(catalog).sort()).toEqual(expectedKeys);
    for (const key of expectedKeys) expect(catalog[key]?.trim(), key).not.toBe("");
  });

  it.each(REFUSALS)(
    "$code $reason takes the same arguments in every locale, all of them its own details",
    (refusal) => {
      const key = hostRefusalCatalogKey(refusal);
      const details = "details" in refusal ? Object.keys(refusal.details).sort() : [];
      for (const locale of SUPPORTED_LOCALES) {
        expect(argumentNames(HOST_REFUSAL_CATALOG[locale][key]), `${locale} ${key}`).toEqual(
          details,
        );
      }
    },
  );

  it.each(REFUSALS)(
    "$code $reason renders in every locale with its details in the sentence",
    (refusal) => {
      const rendered = SUPPORTED_LOCALES.map((locale) => renderHostRefusal(refusal, locale));
      for (const sentence of rendered) {
        expect(sentence).not.toMatch(/[{}]/);
        if ("details" in refusal) {
          for (const value of Object.values(refusal.details)) {
            expect(sentence).toContain(String(value));
          }
        }
      }
      // Four sentences, not one copied four times.
      expect(new Set(rendered).size).toBe(SUPPORTED_LOCALES.length);
      // English when no locale is given.
      expect(renderHostRefusal(refusal)).toBe(renderHostRefusal(refusal, "en"));
    },
  );

  it("counts seconds in English as a person would", () => {
    const wait = (retryAfterSeconds: number) =>
      renderHostRefusal({
        code: "unavailable",
        reason: "rate_limited",
        details: { retryAfterSeconds },
      });
    expect(wait(1)).toContain("1 second,");
    expect(wait(30)).toContain("30 seconds,");
  });
});

describe("the body the host writes on an entrance", () => {
  it.each(REFUSALS)(
    "$code $reason with its sentence is the envelope and a message, and nothing else",
    (refusal) => {
      expect(TOOL_ERROR_CODES).toContain(refusal.code);
      const body = { error: refusal, message: renderHostRefusal(refusal) };
      expect(hostRefusalBodySchema.parse(body)).toEqual(body);
      expect(hostRefusalBodySchema.safeParse({ error: refusal }).success).toBe(false);
      expect(hostRefusalBodySchema.safeParse({ ...body, message: "" }).success).toBe(false);
      expect(hostRefusalBodySchema.safeParse({ ...body, detail: "x" }).success).toBe(false);
    },
  );
});
