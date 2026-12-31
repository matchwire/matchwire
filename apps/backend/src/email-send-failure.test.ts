import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
}));

import * as Sentry from "@sentry/node";
import { captureEmailSendFailure } from "./email-send-failure";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("captureEmailSendFailure", () => {
  it("captures with the notification mail path and the delivery id", () => {
    const failure = new Error("connection lost");
    captureEmailSendFailure(failure, "delivery-1");
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(failure, {
      tags: { mail_path: "notification", mail_quota_suspect: false },
      contexts: { email_delivery: { id: "delivery-1" } },
    });
  });

  it("tags a quota-suspect refusal and carries the SMTP response code", () => {
    const refusal = Object.assign(new Error("rejected"), {
      responseCode: 550,
      response: "550 5.7.1 monthly quota exceeded",
    });
    captureEmailSendFailure(refusal, "delivery-2");
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(refusal, {
      tags: { mail_path: "notification", mail_quota_suspect: true, smtp_response_code: 550 },
      contexts: { email_delivery: { id: "delivery-2" } },
    });
  });
});
