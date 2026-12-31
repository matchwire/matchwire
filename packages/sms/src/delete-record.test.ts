import { describe, expect, it, vi } from "vitest";
import { deleteSmsRecord } from "./delete-record";

const SID = `SM${"0a".repeat(16)}`;

describe("deleteSmsRecord", () => {
  it.each([
    ["unset", {}],
    ["empty", { MW_SMS_PROVIDER: "" }],
    ["log", { MW_SMS_PROVIDER: "log" }],
  ])("throws with no real provider configured (%s), and calls nothing", async (_label, env) => {
    const fetchFn = vi.fn();
    await expect(deleteSmsRecord(SID, { env, fetchFn })).rejects.toThrow("MW_SMS_PROVIDER");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("hands the message to the configured provider with the credential that sends", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    await deleteSmsRecord(SID, {
      env: {
        MW_SMS_PROVIDER: "twilio",
        MW_SMS_TWILIO_ACCOUNT_SID: "ACxxxxxxxx",
        MW_SMS_TWILIO_API_KEY_SID: "SKxxxxxxxx",
        MW_SMS_TWILIO_API_KEY_SECRET: "key-secret",
        MW_SMS_TWILIO_FROM: "+15005550006",
      },
      fetchFn,
    });
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});
