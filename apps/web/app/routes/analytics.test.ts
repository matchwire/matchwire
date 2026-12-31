import { describe, expect, it } from "vitest";
import { action, loader } from "./analytics";

describe("/analytics redirects to the employer report", () => {
  it("GET answers 301 to /report", () => {
    const response = loader();
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe("/report");
  });

  it("POST answers 301 to /report", () => {
    const response = action();
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe("/report");
  });
});
