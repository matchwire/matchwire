import { describe, expect, it } from "vitest";
import {
  CANDIDATE_DECISIONS_HREF,
  CANDIDATE_SWITCH_HREF,
  candidateDecisionDetailHref,
  candidateDecisionsHref,
} from "./candidate-home";

const REF = "11111111-1111-4111-8111-111111111111";
const read = (href: string) => new URL(href, "https://matchwire.invalid");

describe("canonical candidate destinations", () => {
  it("uses realm=candidate only on the switch link and preserves the plain list constant", () => {
    expect(CANDIDATE_SWITCH_HREF).toBe("/?realm=candidate");
    expect(candidateDecisionsHref()).toBe(CANDIDATE_DECISIONS_HREF);
  });

  it("builds tab, page, logPage and panel parameters without realm regardless of order", () => {
    const paged = read(candidateDecisionsHref({ tab: "continue", page: 2 }));
    expect(paged.pathname).toBe("/decisions");
    expect(Object.fromEntries(paged.searchParams)).toEqual({ tab: "continue", page: "2" });
    const log = read(candidateDecisionsHref({ tab: "log", logPage: 3 }));
    expect(Object.fromEntries(log.searchParams)).toEqual({ tab: "log", logPage: "3" });
    const panel = read(candidateDecisionsHref({ panel: `slot:${REF}` }));
    expect(Object.fromEntries(panel.searchParams)).toEqual({ panel: `slot:${REF}` });
  });

  it("encodes detail references including colons and non-ASCII characters without a query", () => {
    expect(candidateDecisionDetailHref("slot", REF)).toBe(`/decisions/slot/${REF}`);
    const fact = read(candidateDecisionDetailHref("fact", "proficiency:型"));
    expect(fact.pathname).toBe(`/decisions/fact/${encodeURIComponent("proficiency:型")}`);
    expect(fact.search).toBe("");
  });
});
