import { describe, expect, it } from "vitest";
import { localeTestInstance } from "../i18n/test-instance";
import type { AnswerFileRefusal } from "../import-tray.server";
import { materialUploadRefusalText } from "./material-upload-refusal-text";

describe("materialUploadRefusalText", () => {
  it("says the Japanese sentences the shelf says", () => {
    const t = localeTestInstance("ja").t;
    expect(materialUploadRefusalText(t, "unsupported_format")).toBe(
      "この形式のファイルは読み込めません",
    );
    expect(materialUploadRefusalText(t, "content_too_large")).toBe(
      "サイズが上限を超えているため読み込めません",
    );
    expect(materialUploadRefusalText(t, "invalid_json_resume")).toBe(
      "JSON Resumeとして読めませんでした",
    );
    expect(materialUploadRefusalText(t, "no_extractable_content")).toBe(
      "読み取れる内容が見つかりませんでした。PDF・Word・テキストなど、テキストを含むファイルでお試しください。",
    );
    expect(materialUploadRefusalText(t, "rate_limited")).toBe(
      "登録が続きすぎています。しばらくおいてからやり直してください",
    );
  });

  it("says nothing for a failed store, a code it does not know, or no reason", () => {
    const t = localeTestInstance("ja").t;
    // The shelf's sentence for a failed store speaks of a row; the card has none.
    expect(materialUploadRefusalText(t, "upload_failed")).toBeUndefined();
    expect(materialUploadRefusalText(t, "extraction_failed")).toBeUndefined();
    expect(materialUploadRefusalText(t, "from_a_later_build" as AnswerFileRefusal)).toBeUndefined();
    expect(materialUploadRefusalText(t, undefined)).toBeUndefined();
  });
});
