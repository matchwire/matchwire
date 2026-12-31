import { describe, expect, it } from "vitest";
import { type DatabaseUrlEnv, requireDatabaseUrl } from "./db.server";

/** Production requires `DATABASE_URL`; development and tests keep lazy resolution. */
describe("requireDatabaseUrl", () => {
  function thrownMessage(env: DatabaseUrlEnv): string {
    try {
      requireDatabaseUrl(env);
    } catch (error) {
      if (error instanceof Error) return error.message;
    }
    throw new Error("requireDatabaseUrl did not throw an Error");
  }

  /** What an operator needs in either case: where to set it, what shape, where to read more. */
  function expectRecoveryStep(message: string): void {
    expect(message).toContain("the environment of the web process");
    expect(message).toContain("postgresql://USER:PASSWORD@HOST:PORT/DATABASE");
    expect(message).toContain("docker/README.md");
  }

  it("throws in production when DATABASE_URL is unset, saying that it is not set", () => {
    const message = thrownMessage({ NODE_ENV: "production" });
    expect(message).toContain("DATABASE_URL is not set");
    expectRecoveryStep(message);
  });

  it("throws in production when DATABASE_URL is the empty string, saying that it is empty", () => {
    const message = thrownMessage({ NODE_ENV: "production", DATABASE_URL: "" });
    expect(message).toContain("DATABASE_URL is set but empty");
    expectRecoveryStep(message);
  });

  it("passes in production when DATABASE_URL is set", () => {
    expect(() =>
      requireDatabaseUrl({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://app:secret@db.internal:5432/matchwire",
      }),
    ).not.toThrow();
  });

  it("passes outside production even when DATABASE_URL is unset (dev/test lazy resolution)", () => {
    expect(() => requireDatabaseUrl({})).not.toThrow();
    expect(() => requireDatabaseUrl({ NODE_ENV: "development" })).not.toThrow();
    expect(() => requireDatabaseUrl({ NODE_ENV: "test" })).not.toThrow();
  });
});
