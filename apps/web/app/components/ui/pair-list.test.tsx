import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { classesByTestId } from "../../testing/tag-classes";
import {
  PAIR_COLUMNS_CLASSES,
  PAIR_LIST_CLASSES,
  PAIR_ROW_CLASSES,
  PAIR_TERM_CLASSES,
  PAIR_VALUE_CLASSES,
  Pair,
  PairList,
} from "./pair-list";

const markup = renderToStaticMarkup(
  <PairList>
    <Pair term="Workplace" testId="stated">
      Tokyo headquarters
    </Pair>
    <Pair term="Probation" blank testId="blank">
      Missing
    </Pair>
  </PairList>,
);

describe("PairList", () => {
  it("the list measures the box it is placed in: the dl sits directly inside a container", () => {
    expect(markup).toMatch(/^<div class="@container"><dl class="[^"]*">/);
    expect(markup.split("@container").length - 1).toBe(1);
  });

  it("a narrow container stacks heading over value: one column, 4px inside a pair, 12px between pairs", () => {
    const list = /<dl class="([^"]*)"/.exec(markup)?.[1]?.split(" ") ?? [];
    expect(list).toEqual(expect.arrayContaining(["m-0", "grid", "grid-cols-1", "gap-y-3"]));
    const row = /<dl[^>]*><div class="([^"]*)"/.exec(markup)?.[1]?.split(" ") ?? [];
    expect(row).toEqual(["grid", "gap-y-1", "@sm:contents"]);
    expect(PAIR_ROW_CLASSES).toBe("grid gap-y-1 @sm:contents");
  });

  it("from 24rem the list is the two-column form: thirds, 16px between columns, 6px between rows, the row dissolved into the grid", () => {
    const list = PAIR_LIST_CLASSES.split(" ");
    expect(list).toEqual(
      expect.arrayContaining(["@sm:grid-cols-pair", "@sm:gap-x-4", "@sm:gap-y-1.5"]),
    );
    // No viewport breakpoint decides the form: only the container's width.
    expect(
      `${PAIR_LIST_CLASSES} ${PAIR_ROW_CLASSES} ${PAIR_TERM_CLASSES} ${PAIR_VALUE_CLASSES}`,
    ).not.toMatch(/(^| )(sm|md|lg|xl|max-sm|max-md):/);
    expect(PAIR_TERM_CLASSES.split(" ")).toContain("@sm:col-span-1");
    expect(PAIR_VALUE_CLASSES.split(" ")).toContain("@sm:col-span-2");
  });

  it("the heading's column is never narrower than its longest word, and is a third while every word fits", () => {
    expect(PAIR_COLUMNS_CLASSES).toBe("grid-cols-pair");
    expect(PAIR_LIST_CLASSES.split(" ")).toContain(`@sm:${PAIR_COLUMNS_CLASSES}`);
    const css = readFileSync(resolve(import.meta.dirname, "../../app.css"), "utf8");
    expect(css).toContain(
      "--grid-template-columns-pair: minmax(min-content, 1fr) repeat(2, minmax(0, 1fr));",
    );
  });

  it("a heading wraps inside its box and a value breaks anywhere; both keep the 12.5px step", () => {
    const term = /<dt class="([^"]*)"/.exec(markup)?.[1]?.split(" ") ?? [];
    expect(term).toEqual(
      expect.arrayContaining(["min-w-0", "wrap-break-word", "text-fg-muted", "text-sub"]),
    );
    expect(term).not.toContain("wrap-anywhere");
    for (const id of ["stated", "blank"]) {
      expect(classesByTestId(markup, id)).toEqual(
        expect.arrayContaining(["m-0", "min-w-0", "wrap-anywhere", "text-sub"]),
      );
    }
  });

  it("a stated value is foreground, a blank one faint", () => {
    expect(classesByTestId(markup, "stated")).toContain("text-fg");
    expect(classesByTestId(markup, "stated")).not.toContain("text-fg-faint");
    expect(classesByTestId(markup, "blank")).toContain("text-fg-faint");
    expect(classesByTestId(markup, "blank")).not.toContain("text-fg");
  });
});
