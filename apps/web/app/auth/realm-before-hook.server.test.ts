import { APIError } from "better-auth/api";
import { describe, expect, it } from "vitest";
import {
  containsNul,
  dropAccountNameAndImage,
  dropPasskeyRegistrationName,
  NUL_CHARACTER_CODE,
  refuseNulCharacter,
} from "./realm-before-hook.server";

describe("dropPasskeyRegistrationName", () => {
  it("removes the name from a registration's body in place and keeps every other key", () => {
    const response = { id: "credential" };
    const body = { response, name: "named from outside", createSession: true };
    dropPasskeyRegistrationName({ path: "/passkey/verify-registration", body });
    expect(Object.keys(body)).toEqual(["response", "createSession"]);
    expect(body.response).toBe(response);
    expect(body.createSession).toBe(true);
  });

  it("leaves a registration that sent no name as it was", () => {
    const body = { response: { id: "credential" } };
    dropPasskeyRegistrationName({ path: "/passkey/verify-registration", body });
    expect(body).toEqual({ response: { id: "credential" } });
  });

  it("does not touch the body of any other path", () => {
    for (const path of ["/sign-up/email", "/change-password", "/update-user", "/passkey"]) {
      const body = { name: "an account's name", newPassword: "x" };
      dropPasskeyRegistrationName({ path, body });
      expect([path, body]).toEqual([path, { name: "an account's name", newPassword: "x" }]);
    }
  });

  it("accepts a request with no body", () => {
    expect(() =>
      dropPasskeyRegistrationName({ path: "/passkey/verify-registration", body: undefined }),
    ).not.toThrow();
  });

  it("removes the name from the query of the request that starts a registration, in place, and keeps every other key", () => {
    const query = { authenticatorAttachment: "platform", name: "named from outside" };
    dropPasskeyRegistrationName({ path: "/passkey/generate-register-options", query });
    expect(query).toEqual({ authenticatorAttachment: "platform" });
  });

  it("leaves a start that sent no name, or no query, as it was", () => {
    const query = { authenticatorAttachment: "cross-platform" };
    dropPasskeyRegistrationName({ path: "/passkey/generate-register-options", query });
    expect(query).toEqual({ authenticatorAttachment: "cross-platform" });
    expect(() =>
      dropPasskeyRegistrationName({ path: "/passkey/generate-register-options", query: undefined }),
    ).not.toThrow();
  });

  it("reads the name where each request carries it: a start's body and a completion's query are left alone", () => {
    const startBody = { name: "in the body" };
    const completionQuery = { name: "in the query" };
    dropPasskeyRegistrationName({ path: "/passkey/generate-register-options", body: startBody });
    dropPasskeyRegistrationName({
      path: "/passkey/verify-registration",
      body: {},
      query: completionQuery,
    });
    expect(startBody).toEqual({ name: "in the body" });
    expect(completionQuery).toEqual({ name: "in the query" });
  });

  it("does not touch the query of any other path", () => {
    for (const path of [
      "/passkey/generate-authenticate-options",
      "/oauth2/authorize",
      "/get-session",
      "/passkey",
    ]) {
      const query = { name: "a query's name", state: "x" };
      dropPasskeyRegistrationName({ path, query });
      expect([path, query]).toEqual([path, { name: "a query's name", state: "x" }]);
    }
  });
});

describe("dropAccountNameAndImage", () => {
  it("empties a sign-up's name and removes its image, in place, keeping every other key", () => {
    const body = { email: "a@example.com", password: "p", name: "named from outside", image: "x" };
    dropAccountNameAndImage({ path: "/sign-up/email", body });
    expect(body).toEqual({ email: "a@example.com", password: "p", name: "" });
  });

  it("gives a sign-up that sent no name the empty one the library's body shape requires", () => {
    const body: Record<string, unknown> = { email: "a@example.com", password: "p" };
    dropAccountNameAndImage({ path: "/sign-up/email", body });
    expect(body).toEqual({ email: "a@example.com", password: "p", name: "" });
  });

  it("removes a magic-link sign-in's name and keeps every other key", () => {
    const body = { email: "a@example.com", name: "named from outside", callbackURL: "/jobs" };
    dropAccountNameAndImage({ path: "/sign-in/magic-link", body });
    expect(body).toEqual({ email: "a@example.com", callbackURL: "/jobs" });
  });

  it("does not touch the body of any other path", () => {
    for (const path of [
      "/update-user",
      "/sign-in/email",
      "/sign-up",
      "/passkey/verify-registration",
    ]) {
      const body = { name: "an account's name", image: "x" };
      dropAccountNameAndImage({ path, body });
      expect([path, body]).toEqual([path, { name: "an account's name", image: "x" }]);
    }
  });

  it("accepts a request with no body", () => {
    expect(() =>
      dropAccountNameAndImage({ path: "/sign-up/email", body: undefined }),
    ).not.toThrow();
  });
});

const NUL = "\u0000";

describe("containsNul", () => {
  it("finds a NUL in a string, a nested value, an array item and a key", () => {
    expect(containsNul(`a${NUL}b`)).toBe(true);
    expect(containsNul({ email: `a${NUL}@example.com` })).toBe(true);
    expect(containsNul({ response: { response: { transports: ["usb", `in${NUL}ternal`] } } })).toBe(
      true,
    );
    expect(containsNul({ [`na${NUL}me`]: "value" })).toBe(true);
    expect(containsNul([[[{ deep: [NUL] }]]])).toBe(true);
  });

  it("finds one at any depth", () => {
    let nested: unknown = NUL;
    for (let depth = 0; depth < 50_000; depth += 1)
      nested = depth % 2 === 0 ? [nested] : { nested };
    expect(containsNul(nested)).toBe(true);
  });

  it("passes a value with none, whatever its shape", () => {
    expect(containsNul(undefined)).toBe(false);
    expect(containsNul(null)).toBe(false);
    expect(containsNul("")).toBe(false);
    expect(containsNul(0)).toBe(false);
    expect(containsNul(true)).toBe(false);
    expect(containsNul({ email: "a@example.com", list: ["a", 1, null, { b: "\\u0000" }] })).toBe(
      false,
    );
  });

  it("ends on a value that holds itself", () => {
    const loop: Record<string, unknown> = { name: "a" };
    loop.self = loop;
    expect(containsNul(loop)).toBe(false);
  });
});

describe("refuseNulCharacter", () => {
  function refusal(ctx: { body?: unknown; query?: unknown }): unknown {
    try {
      refuseNulCharacter(ctx);
    } catch (error) {
      return error;
    }
    return undefined;
  }

  it("refuses a NUL in the body or the query with a 400", () => {
    for (const ctx of [{ body: { name: `a${NUL}` } }, { query: { state: `a${NUL}` } }]) {
      const error = refusal(ctx);
      expect(error).toBeInstanceOf(APIError);
      expect((error as APIError).statusCode).toBe(400);
      expect((error as APIError).body?.code).toBe(NUL_CHARACTER_CODE);
    }
  });

  it("returns nothing for a request without one, and for a request with no body", () => {
    expect(refuseNulCharacter({ body: { email: "a@example.com" }, query: { a: "b" } })).toBe(
      undefined,
    );
    expect(refuseNulCharacter({})).toBe(undefined);
  });
});
