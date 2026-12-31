import { candidateDecisionDetailHref } from "./candidate-home";
import { describe, expect, it } from "vitest";
import { jobViewContext } from "./job-view-context";

/**
 * The fromContext parser validates refs before any href is built, every back target is app-relative, and every
 * failure degrades to the `search` default (no open redirect, no oracle).
 */

const JOB = "22222222-2222-4222-8222-222222222222";
const REF = "66666666-6666-4666-8666-666666666666";

const url = (query: string) => new URL(`https://app.example/search/${JOB}${query}`);

const SEARCH_DEFAULT = { value: "search", backHref: "/search", carry: "" };

describe("jobViewContext", () => {
  it("no from / unknown from → the search default", () => {
    expect(jobViewContext(url(""))).toEqual(SEARCH_DEFAULT);
    expect(jobViewContext(url("?from=search"))).toEqual(SEARCH_DEFAULT);
    expect(jobViewContext(url("?from=owner"))).toEqual(SEARCH_DEFAULT);
  });

  it("maps interests to the search lens URL", () => {
    expect(jobViewContext(url("?from=interests"))).toEqual({
      value: "interests",
      backHref: "/search?tab=interests",
      carry: "?from=interests",
    });
  });

  it("decide: kind/ref validated against the candidate decision-kind vocabulary + UUID", () => {
    expect(jobViewContext(url(`?from=decide&d=slot/${REF}`))).toEqual({
      value: "decide",
      backHref: candidateDecisionDetailHref("slot", REF),
      carry: `?from=decide&d=slot/${REF}`,
    });
    // A malformed decision link falls back to search.
    expect(jobViewContext(url(`?from=decide&d=unknown/${REF}`))).toEqual(SEARCH_DEFAULT);
    expect(jobViewContext(url(`?from=decide&d=apply/${REF}`))).toEqual(SEARCH_DEFAULT);
    expect(jobViewContext(url("?from=decide&d=slot/not-a-uuid"))).toEqual(SEARCH_DEFAULT);
    expect(jobViewContext(url("?from=decide"))).toEqual(SEARCH_DEFAULT);
    expect(jobViewContext(url(`?from=decide&d=slot/${REF}/extra`))).toEqual(SEARCH_DEFAULT);
  });

  it("eng / thread: UUID refs only — the raw parameter never reaches an href", () => {
    expect(jobViewContext(url(`?from=eng&e=${REF}`))).toEqual({
      value: "eng",
      backHref: `/engagements/${REF}`,
      carry: `?from=eng&e=${REF}`,
    });
    expect(jobViewContext(url(`?from=thread&t=${REF}`))).toEqual({
      value: "thread",
      backHref: `/conversations/${REF}`,
      carry: `?from=thread&t=${REF}`,
    });
    // The open-redirect shapes degrade to /search.
    expect(jobViewContext(url("?from=eng&e=https://evil.example"))).toEqual(SEARCH_DEFAULT);
    expect(jobViewContext(url("?from=thread&t=//evil.example"))).toEqual(SEARCH_DEFAULT);
    expect(jobViewContext(url("?from=eng"))).toEqual(SEARCH_DEFAULT);
  });
});
