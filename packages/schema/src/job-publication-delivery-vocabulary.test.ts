import { describe, expect, it } from "vitest";
import {
  jobPublicationDeliveryDestinationSchema as destinations,
  jobPublicationDeliveryOutcomeSchema as outcomes,
  jobPublicationDeliveryStatusSchema as statuses,
} from "./index";

describe("the delivery receipts' vocabulary", () => {
  it("holds exactly the two destinations, five statuses and eight outcomes", () => {
    expect(destinations.options).toEqual(["google_indexing", "indexnow"]);
    expect(statuses.options).toEqual(["pending", "accepted", "unneeded", "superseded", "failed"]);
    expect(outcomes.options).toEqual([
      "accepted",
      "accepted_key_pending",
      "rate_limited",
      "server_error",
      "rejected",
      "unauthorized",
      "page_unconfirmed",
      "url_refused",
    ]);
  });
});
