import { describe, expect, it } from "vitest";
import { registerOrgImportErrorLabel } from "./company-import.server";
import { SUPPORTED_LOCALES } from "./i18n/config";
import { localeTestInstance } from "./i18n/test-instance";

describe("a file that holds nothing", () => {
  it.each(SUPPORTED_LOCALES)("is named in the banner's sentence (%s)", (locale) => {
    const t = localeTestInstance(locale).t;
    const label = registerOrgImportErrorLabel(t, {
      ok: false,
      error: "empty_file",
      name: "empty.pdf",
    });
    expect(label).toBe(t("import:formError.empty_file", { name: "empty.pdf" }));
    expect(label).toContain("empty.pdf");
    expect(label).not.toMatch(/formError/);
  });

  it("a format refusal lists the four documents an org registration takes, by name", () => {
    expect(
      registerOrgImportErrorLabel(localeTestInstance("ja").t, {
        ok: false,
        error: "unsupported_file",
        name: "photo.png",
      }),
    ).toBe(
      "「photo.png」は対応していないファイル形式です。使える形式は.pdf / .docx / .txt / .mdです。",
    );
  });

  it("is named in Japanese the way the staging face names it", () => {
    expect(
      registerOrgImportErrorLabel(localeTestInstance("ja").t, {
        ok: false,
        error: "empty_file",
        name: "empty.pdf",
      }),
    ).toBe("「empty.pdf」は空のファイルです");
  });
});
