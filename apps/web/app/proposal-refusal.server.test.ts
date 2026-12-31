import { proposalRefusalTextPoint } from "@matchwire/edition";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "./i18n/test-instance";
import jaIntent from "./locales/ja/intent.json";
import { proposalRefusalMessage } from "./proposal-refusal.server";

/**
 * The sentence of a proposal's refusal: a relayed word goes to the text
 * point `proposal.refusal` and falls to the generic sentence when nothing
 * answers; the core's own words never go there. The function table stands in
 * for the two builds, as in ./edition-web-fragment.server.test.ts.
 */

const table = vi.hoisted(() => ({ texts: {} as Record<string, unknown> }));
vi.mock("./edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return {};
  },
  get editionWebFragmentTexts() {
    return table.texts;
  },
}));

const t = jaTestInstance().t;
const generic = (reason: string): string => jaIntent.refusal.fallback.replace("{reason}", reason);
const WORD = "test_ee_refusal";

beforeEach(() => {
  table.texts = {};
});

describe("proposalRefusalMessage for a refusal the one question relayed", () => {
  it("in a build without a module: the generic sentence with the module's word verbatim", () => {
    expect(proposalRefusalMessage(t, { refused: WORD, relayed: true })).toBe(generic(WORD));
  });

  it("with a function at the point: its sentence, handed the word and the request's translator and nothing else", () => {
    const text = vi.fn(
      ({ reason, t: translate }: { reason: string; t: typeof t }) =>
        `${translate("intent:refusal.cannot_propose")} [${reason}]`,
    );
    table.texts = { [proposalRefusalTextPoint.id]: text };
    expect(proposalRefusalMessage(t, { refused: WORD, relayed: true, terms: true })).toBe(
      `${jaIntent.refusal.cannot_propose} [${WORD}]`,
    );
    expect(text).toHaveBeenCalledTimes(1);
    // The point's own arguments, by identity: `terms` is not among them.
    expect(text.mock.calls[0]?.[0]).toStrictEqual({ reason: WORD, t });
    expect(text.mock.calls[0]?.[0]?.t).toBe(t);
  });

  it("with a function that has no words for the word: the generic sentence", () => {
    table.texts = { [proposalRefusalTextPoint.id]: () => null };
    expect(proposalRefusalMessage(t, { refused: WORD, relayed: true })).toBe(generic(WORD));
  });

  it("throws what the function throws, the same error", () => {
    const failure = new Error("test-ee text failed");
    table.texts = {
      [proposalRefusalTextPoint.id]: () => {
        throw failure;
      },
    };
    expect(() => proposalRefusalMessage(t, { refused: WORD, relayed: true })).toThrow(failure);
  });
});

describe("proposalRefusalMessage for the core's own refusal", () => {
  it.each([
    ["cannot_propose", false, jaIntent.refusal.cannot_propose],
    ["refused_organization", false, jaIntent.refusal.cannot_propose],
    ["already_proposed", false, jaIntent.refusal.already_proposed],
    ["already_proposed", true, jaIntent.refusal.already_proposed_terms],
  ])(
    "says its own sentence for %s (terms: %s) and never asks the point, a function there or not",
    (refused, terms, sentence) => {
      const text = vi.fn(() => "test-ee: a module must not reword the core");
      table.texts = { [proposalRefusalTextPoint.id]: text };
      expect(proposalRefusalMessage(t, { refused, terms })).toBe(sentence);
      expect(text).not.toHaveBeenCalled();
    },
  );

  it("a word the core does not know, not relayed: the generic sentence, the point unasked", () => {
    const text = vi.fn(() => "test-ee: unasked");
    table.texts = { [proposalRefusalTextPoint.id]: text };
    expect(proposalRefusalMessage(t, { refused: WORD })).toBe(generic(WORD));
    expect(text).not.toHaveBeenCalled();
  });
});
