import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  appendInstruction,
  applyRewriteOutcome,
  InstructedRewrite,
  type RewriteControl,
  RewriteHands,
  useRewriteField,
} from "./rewrite-parts";
import { toast } from "./ui/toast";

vi.mock("./ui/toast", () => ({ toast: vi.fn(), UNDO_TOAST_MS: 20_000 }));

// The hook half needs a fetcher whose submit we can capture; everything else
// of react-router stays real (renderToStaticMarkup needs no router here).
const submitMock = vi.fn();
vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useFetcher: () => ({ state: "idle", data: undefined, submit: submitMock }),
  };
});

/**
 * The shared beautify result pickup supports
 * pickup — replace + undo restoring the submitted original CLIENT-SIDE only
 * (nothing was saved, so there is no save action to fire and no server
 * round-trip to undo), the no-change toast, and the error toast leaving the
 * value untouched. Plus the hook's submission shape: the caller-supplied
 * `action` (the route whose realm gate owns the field) and the
 * kind=instructed payload, with the empty-instruction guard.
 */

const toastMock = vi.mocked(toast);
const t = ((key: string) => `t:${key}`) as never;

beforeEach(() => {
  toastMock.mockClear();
  submitMock.mockClear();
});

describe("applyRewriteOutcome", () => {
  it("different text: replaces the value and offers the undo restoring the original", () => {
    const onReplace = vi.fn();
    applyRewriteOutcome({ data: { ok: true, text: "polished" }, original: "raw", onReplace, t });
    expect(onReplace).toHaveBeenCalledExactlyOnceWith("polished");
    const options = toastMock.mock.calls[0]?.[0];
    expect(options?.title).toBe("t:rewrite:applied");
    expect(options?.durationMs).toBe(20_000);
    expect(options?.action?.label).toBe("t:common:action.undo");
    // Undo is a pure client-side value restore — no fetcher, no server.
    options?.action?.onClick();
    expect(onReplace).toHaveBeenLastCalledWith("raw");
    expect(onReplace).toHaveBeenCalledTimes(2);
  });

  it("leaves identical text unchanged and reports that no edits were needed", () => {
    const onReplace = vi.fn();
    applyRewriteOutcome({ data: { ok: true, text: "same" }, original: "same", onReplace, t });
    expect(onReplace).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledExactlyOnceWith({
      title: "t:rewrite:noChange",
    });
  });

  it("action error (400/429/502): error toast with the server message, value untouched", () => {
    const onReplace = vi.fn();
    applyRewriteOutcome({ data: { error: "server says no" }, original: "raw", onReplace, t });
    expect(onReplace).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledExactlyOnceWith({
      title: "server says no",
      variant: "error",
    });
  });

  it("transport failure (the route's clientAction answer): one error toast with the shared sentence, value untouched", () => {
    const onReplace = vi.fn();
    applyRewriteOutcome({ data: { transportFailed: true }, original: "raw", onReplace, t });
    expect(onReplace).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledExactlyOnceWith({
      title: "t:common:error.sendFailed",
      variant: "error",
    });
  });

  it("draft mode replaces without the applied or undo toast", () => {
    const onReplace = vi.fn();
    applyRewriteOutcome({
      data: { ok: true, text: "Suggested rewrite" },
      original: "Original text",
      onReplace,
      t,
      mode: "draft",
    });
    expect(onReplace).toHaveBeenCalledExactlyOnceWith("Suggested rewrite");
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("draft mode still surfaces the no-change case as a toast", () => {
    const onReplace = vi.fn();
    applyRewriteOutcome({
      data: { ok: true, text: "same" },
      original: "same",
      onReplace,
      t,
      mode: "draft",
    });
    expect(onReplace).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledExactlyOnceWith({ title: "t:rewrite:noChange" });
  });

  it("routes fact_needed to onFactNeeded without replace or toast", () => {
    const onReplace = vi.fn();
    const onFactNeeded = vi.fn();
    applyRewriteOutcome({
      data: { ok: true, factNeeded: true, question: "Do you have figures?" },
      original: "Original text",
      onReplace,
      t,
      onFactNeeded,
    });
    expect(onFactNeeded).toHaveBeenCalledExactlyOnceWith("Do you have figures?");
    expect(onReplace).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("shows fact_needed as a plain toast when no handler is provided", () => {
    const onReplace = vi.fn();
    applyRewriteOutcome({
      data: { ok: true, factNeeded: true, question: "Do you have figures?" },
      original: "Original text",
      onReplace,
      t,
    });
    expect(onReplace).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledExactlyOnceWith({ title: "Do you have figures?" });
  });
});

describe("appendInstruction", () => {
  it("empty or whitespace-only current value becomes the label alone", () => {
    expect(appendInstruction("", "Make it concise", "、")).toBe("Make it concise");
    expect(appendInstruction("   ", "Make it concise", "、")).toBe("Make it concise");
  });

  it("non-empty current value is kept verbatim ahead of joiner + label", () => {
    expect(appendInstruction("Lead with results", "Make it concise", "、")).toBe(
      "Lead with results、Make it concise",
    );
    // The en joiner carries its own spacing; the current value is not trimmed.
    expect(appendInstruction("Lead with results", "Make it concise", ", ")).toBe(
      "Lead with results, Make it concise",
    );
  });

  it("the same label appends again — no dedupe (the input stays free-editable)", () => {
    expect(appendInstruction("Make it concise", "Make it concise", "、")).toBe(
      "Make it concise、Make it concise",
    );
  });
});

/** Render a hook-capturing component; the control survives the static pass. */
function capture(args: { field: string; value: string; action: string }): RewriteControl {
  let control: RewriteControl | null = null;
  function Harness(): null {
    control = useRewriteField({ ...args, onReplace: () => {} });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  if (control === null) throw new Error("hook did not run");
  return control;
}

describe("useRewriteField submissions", () => {
  it("beautify posts _action=rewrite-field to the caller's action (no /profile hardcode)", () => {
    capture({ field: "company.intro", value: "Introduction text", action: "/company" }).beautify();
    expect(submitMock).toHaveBeenCalledExactlyOnceWith(
      {
        _action: "rewrite-field",
        kind: "beautify",
        field: "company.intro",
        text: "Introduction text",
      },
      { method: "post", action: "/company" },
    );
  });

  it("instructed posts kind=instructed with the instruction to the caller's action", () => {
    capture({
      field: "job.tell.meetCriteria",
      value: "Distributed systems experience",
      action: "/jobs/j1/tell",
    }).instructed("Be concise");
    expect(submitMock).toHaveBeenCalledExactlyOnceWith(
      {
        _action: "rewrite-field",
        kind: "instructed",
        field: "job.tell.meetCriteria",
        text: "Distributed systems experience",
        instruction: "Be concise",
      },
      { method: "post", action: "/jobs/j1/tell" },
    );
  });

  it("never submits empty or whitespace-only instructions", () => {
    const control = capture({
      field: "job.description",
      value: "Body text",
      action: "/jobs/j1/brief",
    });
    control.instructed("");
    control.instructed("   ");
    expect(submitMock).not.toHaveBeenCalled();
  });
});

/** Static render with the real ja catalog (the mocked fetcher stays idle). */
function renderWithI18n(element: ReactElement): string {
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n: jaTestInstance() }, element));
}

const idleControl: RewriteControl = {
  busy: false,
  disabled: false,
  beautify: () => {},
  instructed: () => {},
};

describe("passing instructions and field to rewrite actions", () => {
  it("InstructedRewrite starts empty with a disabled outline action linked to emptyHint via aria-describedby", () => {
    const markup = renderWithI18n(
      createElement(InstructedRewrite, { control: idleControl, testId: "hands" }),
    );
    expect(markup).toMatch(/data-testid="hands-instruction" value=""/);
    // Empty instruction: the run button explains itself as text, not color.
    const run = markup.match(/<button[^>]*data-testid="hands-run"[^>]*>/)?.[0];
    expect(run).toContain('disabled=""');
    expect(run).not.toContain("bg-wire-solid");
    const describedBy = markup.match(/aria-describedby="([^"]+)"/)?.[1];
    const hint = markup.match(/<p[^>]*data-testid="hands-empty-hint"[^>]*>[^<]*/)?.[0];
    expect(describedBy).toBeTruthy();
    expect(hint).toContain(`id="${describedBy}"`);
    expect(hint).toContain("指示がないと変わりません");
  });

  it("RewriteHands passes field as production callers do and shows both actions with hints but no chips", () => {
    const markup = renderWithI18n(
      createElement(RewriteHands, {
        field: "job.tell.talkingPoints",
        value: "Body text",
        onReplace: () => {},
        action: "/jobs/j1/tell",
        testId: "hands",
      }),
    );
    expect(markup).toContain('data-rewrite-field="job.tell.talkingPoints"');
    expect(markup).toContain('data-testid="hands-beautify"');
    expect(markup).toMatch(/data-testid="hands-instruction" value=""/);
    // The employer faces stay chipless while inheriting the empty-hint contract.
    expect(markup).not.toContain("-preset-");
    expect(markup).toContain('data-testid="hands-empty-hint"');
    expect(markup).toContain("指示がないと変わりません");
  });
});
