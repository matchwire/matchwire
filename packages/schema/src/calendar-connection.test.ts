import { describe, expect, it } from "vitest";
import { calendarConnectorProviderSchema } from "./calendar-connection";

describe("the calendar connector provider vocabulary", () => {
  it("pins the provider list — additive-only, and never merged into the import picker enum", () => {
    expect(calendarConnectorProviderSchema.options).toEqual(["google_calendar"]);
  });
});
