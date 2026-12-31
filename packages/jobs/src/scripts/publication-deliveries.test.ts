import { describe, expect, it } from "vitest";
import { parsePublicationDeliveriesArgs } from "./publication-deliveries";

const JOB = "12345678-1234-4234-8234-123456789abc";

describe("publication-deliveries arguments", () => {
  it("reads status, and requeue for one destination or one of its jobs", () => {
    expect(parsePublicationDeliveriesArgs(["status"])).toEqual({ verb: "status" });
    expect(parsePublicationDeliveriesArgs(["requeue", "--destination", "indexnow"])).toEqual({
      verb: "requeue",
      destination: "indexnow",
    });
    expect(
      parsePublicationDeliveriesArgs(["requeue", "--destination", "google_indexing", "--job", JOB]),
    ).toEqual({ verb: "requeue", destination: "google_indexing", jobId: JOB });
  });

  it.each([
    [[]],
    [["requeue"]],
    [["requeue", "--destination", "bing"]],
    [["requeue", "--destination", "indexnow", "--job", "not-a-uuid"]],
    [["status", "--destination", "indexnow"]],
    [["status", "extra"]],
    [["delete", "--destination", "indexnow"]],
  ])("refuses %j with the usage", (args) => {
    expect(() => parsePublicationDeliveriesArgs(args)).toThrow(/^usage: /);
  });
});
