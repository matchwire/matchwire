import { describe, expect, it } from "vitest";
import { getFixedTForLocale, getRequestlessFixedT } from "./i18next.server";

describe("requestless server translations default to ja", () => {
  it("keeps the raw auth fallback fixed to ja", () => {
    expect(getRequestlessFixedT()("auth:errors.passwordReused")).toBe(
      getFixedTForLocale("ja")("auth:errors.passwordReused"),
    );
  });
});
