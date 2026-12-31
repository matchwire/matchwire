import { describe, expect, it } from "vitest";
import { actorExit, actorUsage } from "./testing/quality-actor-result";

describe("actor result classification", () => {
  it("keeps successful rate-limit notifications successful and missing usage unknown", () => {
    expect(actorExit(0, true, "", '{"type":"rate_limit_event","status":"allowed"}')).toBe(
      "success",
    );
    expect(actorExit(0, true, "quota", "authentication failed")).toBe("success");
    expect(actorUsage(undefined)).toBe("unknown");
    expect(actorUsage({ input_tokens: 3, output_tokens: 4 })).toBe("unknown");
  });
  it("requires a failing result or exit before classifying provider exhaustion", () => {
    expect(actorExit(0, false, "You have hit your limit", "")).toBe("quota");
    expect(actorExit(1, false, "", "Invalid OAuth token")).toBe("authentication_failure");
    expect(actorExit(1, true, "", "")).toBe("provider_failure");
    expect(actorExit(0, false, "", "")).toBe("provider_failure");
    expect(actorExit(1, false, "connection failed", "quota notification")).toBe("provider_failure");
  });
  it("counts only complete nonnegative integer usage", () => {
    const usage = {
      input_tokens: 3,
      output_tokens: 4,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 6,
    };
    expect(actorUsage(usage)).toBe(18);
    expect(actorUsage({ ...usage, output_tokens: -1 })).toBe("unknown");
    expect(actorUsage({ ...usage, input_tokens: Number.MAX_SAFE_INTEGER })).toBe("unknown");
  });
});
