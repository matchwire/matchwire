import { Fragment } from "react";
import { describe, expect, it } from "vitest";
import { Button } from "./button";
import { Field } from "./field";
import { FilterPill } from "./filter-pill";
import { renderEn } from "./i18n.test-helper";
import { Input } from "./input";
import { MaskedField } from "./masked-field";
import { PageHeader } from "./page-header";
import { Pagination } from "./pagination";
import { BulkActionBar } from "./table";
import { Toaster } from "./toast";
import { enTestInstance, localeTestInstance } from "../../i18n/test-instance";

const UI_KEYS = [
  "breadcrumbs",
  "clearSelection",
  "close",
  "maskedName",
  "maskedValue",
  "next",
  "notifications",
  "pagination",
  "previous",
  "remove",
  "removeFilter",
  "required",
  "selectAll",
  "selectionCount",
  "selectRow",
] as const;

describe("common:ui catalog", () => {
  it("uses page rather than step terminology for previous and next in zh-Hant, matching zh-Hans", () => {
    const hant = localeTestInstance("zh-Hant").t;
    expect(hant("common:ui.previous")).toBe("上一頁");
    expect(hant("common:ui.next")).toBe("下一頁");
    const hans = localeTestInstance("zh-Hans").t;
    expect(hans("common:ui.previous")).toBe("上一页");
    expect(hans("common:ui.next")).toBe("下一页");
  });

  it("has non-empty en values for every common:ui key", () => {
    const t = enTestInstance().t;
    for (const key of UI_KEYS) {
      const value = t(`common:ui.${key}`, key === "selectionCount" ? { selectedCount: 3 } : {});
      expect(value).not.toBe("");
      expect(value).not.toContain("common:ui.");
      expect(value).not.toMatch(/[ぁ-んァ-ン一-龯]/u);
    }
  });
});

it("renders representative primitives from the en provider without ja or raw keys", () => {
  const markup = renderEn(
    <Fragment>
      <PageHeader
        breadcrumbs={[{ label: "Jobs", href: "/jobs" }, { label: "Current" }]}
        title="Job"
      />
      <Field label="Name" required>
        <Input />
      </Field>
      <MaskedField kind="name" reason="Hidden until consent." />
      <FilterPill onRemove={() => undefined}>Tokyo</FilterPill>
      <Pagination page={1} pageCount={2} />
      <BulkActionBar count={3} onClear={() => undefined}>
        <Button>Act</Button>
      </BulkActionBar>
      <Toaster />
    </Fragment>,
  );
  for (const expected of [
    "Breadcrumbs",
    "Required",
    "Anonymous candidate",
    "Remove this filter",
    "Pagination",
    "Previous",
    "Next",
    "3 selected",
    "Clear selection",
    "Notifications",
  ]) {
    expect(markup).toContain(expected);
  }
  expect(markup).not.toMatch(/[ぁ-んァ-ン一-龯]/u);
  expect(markup).not.toContain("ui.");
});
