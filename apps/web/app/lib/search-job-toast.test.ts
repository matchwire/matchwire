import type { TFunction } from "i18next";
import { describe, expect, it, vi } from "vitest";
import { UNDO_TOAST_MS } from "../components/ui/toast";
import { searchJobToast } from "./search-job-toast";

// An interrupted send has no verdict. Falling through to “Withdrew your interest” would claim success.
const t = ((key: string) => key) as unknown as TFunction;

describe("searchJobToast", () => {
  const undo = vi.fn();
  const options = { t, companyName: "Acme Ltd.", undo };

  it("a send cut off before the verdict says nothing — the page's Banner speaks (D-248)", () => {
    expect(searchJobToast({ transportFailed: true }, options)).toBeNull();
  });

  it("`withdrawn` stays the interested undo's plain notice (the arm the cut-off send fell through to)", () => {
    expect(searchJobToast({ ok: true, verb: "withdrawn" }, options)).toEqual({
      title: "search:job.interestedUndoneToast",
      dedupeKey: "search-job-saved",
    });
  });

  it("interest shown again after a withdrawal has its own notice and no undo", () => {
    expect(
      searchJobToast({ ok: true, verb: "interested", mutual: true, renewed: true }, options),
    ).toEqual({ title: "search:job.renewedInterestToast", dedupeKey: "search-job-saved" });
  });

  it("errors, the note's draft and the star's own verbs are not this rail's toast", () => {
    expect(searchJobToast({ error: "x" }, options)).toBeNull();
    expect(searchJobToast({ ok: true, draft: "Draft" }, options)).toBeNull();
    expect(searchJobToast({ ok: true, verb: "saved" }, options)).toBeNull();
    expect(searchJobToast({ ok: true, verb: "dismissed" }, options)).toBeNull();
  });

  it("interested and passed carry an undo that re-enters the rail; a mutual pair and a final pass carry none", () => {
    const interested = searchJobToast({ ok: true, verb: "interested" }, options);
    expect(interested).toMatchObject({
      title: "search:job.interestedToast",
      dedupeKey: "search-job-interested",
      durationMs: UNDO_TOAST_MS,
    });
    interested?.action?.onClick();
    expect(undo).toHaveBeenLastCalledWith("undo-interest");
    const passed = searchJobToast({ ok: true, verb: "passed" }, options);
    expect(passed).toMatchObject({ dedupeKey: "search-job-passed", durationMs: UNDO_TOAST_MS });
    passed?.action?.onClick();
    expect(undo).toHaveBeenLastCalledWith("undo-pass");
    expect(searchJobToast({ ok: true, verb: "interested", mutual: true }, options)).toEqual({
      title: "decisions:decided.matchMutual",
      dedupeKey: "search-job-saved",
    });
    expect(searchJobToast({ ok: true, verb: "passed", final: true }, options)).toEqual({
      title: "search:job.passedToast",
      dedupeKey: "search-job-saved",
    });
    expect(searchJobToast({ ok: true, verb: "reopened" }, options)).toEqual({
      title: "search:job.passUndoneToast",
      dedupeKey: "search-job-saved",
    });
  });
});
