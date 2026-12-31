import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logServerError } from "./error-log.server";

/** A value shaped like a token, nowhere else in this file's expectations. */
const MARK = "probe-token-mark-91c4e2";

describe("logServerError", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes the record to stderr as one string argument, so Node prints it verbatim", () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const pg = new Error('relation "candidate_auth_verifications" does not exist');
    logServerError(
      new DrizzleQueryError(
        'select "id" from "candidate_auth_verifications" where "identifier" = $1',
        [`reset-password:${MARK}`],
        pg,
      ),
    );
    expect(stderr).toHaveBeenCalledOnce();
    const [record] = stderr.mock.calls[0] ?? [];
    expect(typeof record).toBe("string");
    expect(record).toContain("Failed query:");
    expect(record).not.toContain(MARK);
  });
});
