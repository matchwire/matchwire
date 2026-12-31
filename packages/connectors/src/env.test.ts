import { afterEach, describe, expect, it } from "vitest";
import { getConnectorCredentials, isConnectorConfigured } from "./env";

afterEach(() => {
  delete process.env.MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID;
  delete process.env.MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET;
  delete process.env.MW_CONNECTOR_NOTION_CLIENT_ID;
  delete process.env.MW_CONNECTOR_NOTION_CLIENT_SECRET;
  delete process.env.MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID;
  delete process.env.MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET;
});

describe("isConnectorConfigured", () => {
  it("is false without the provider's pair, never throwing", () => {
    expect(isConnectorConfigured("google_drive")).toBe(false);
    process.env.MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID = "test-client";
    expect(isConnectorConfigured("google_drive")).toBe(false);
  });

  it("gates per provider on both values being non-empty", () => {
    process.env.MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID = "test-client";
    process.env.MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET = "test-secret";
    expect(isConnectorConfigured("google_drive")).toBe(true);
    expect(isConnectorConfigured("notion")).toBe(false);
    process.env.MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET = "";
    expect(isConnectorConfigured("google_drive")).toBe(false);
  });

  it("gates the calendar axis on its OWN pair — independent of the Drive and sign-in clients", () => {
    process.env.MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID = "drive-client";
    process.env.MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET = "drive-secret";
    expect(isConnectorConfigured("google_calendar")).toBe(false);
    process.env.MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID = "calendar-client";
    expect(isConnectorConfigured("google_calendar")).toBe(false);
    process.env.MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET = "calendar-secret";
    expect(isConnectorConfigured("google_calendar")).toBe(true);
  });
});

describe("getConnectorCredentials", () => {
  it("returns the pair when set and fails loudly when not", () => {
    process.env.MW_CONNECTOR_NOTION_CLIENT_ID = "notion-client";
    process.env.MW_CONNECTOR_NOTION_CLIENT_SECRET = "notion-secret";
    expect(getConnectorCredentials("notion")).toEqual({
      clientId: "notion-client",
      clientSecret: "notion-secret",
    });
    expect(() => getConnectorCredentials("google_drive")).toThrow(
      "MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID must be set",
    );
  });
});
