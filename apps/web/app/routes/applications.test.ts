import { describe, expect, it } from "vitest";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { action, loader } from "./applications";

describe("permanent redirect from /applications", () => {
  it("redirects GET and POST to the candidate-specific home with 301 despite an active staff session", () => {
    for (const response of [loader(), action()]) {
      expect(response.status).toBe(301);
      expect(response.headers.get("Location")).toBe(CANDIDATE_HOME_HREF);
    }
  });
});
