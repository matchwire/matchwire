import { afterEach, describe, expect, it } from "vitest";
import { getExtensionBundle, hasExtension } from "../registry";
import { httpRouteBundleSlot } from "../slots/http";
import { editionMetadataSlot } from "../slots/metadata";
import { loadInlineEdition, oneHttpRoute, resetEditionState } from "../testing";

const METADATA = { name: "@matchwire/testing-http-test", version: "0.0.1" };

/** A response that records what the handler asked of it. */
function recordingResponse() {
  const asked: unknown[] = [];
  return {
    asked,
    status(code: number) {
      asked.push(["status", code]);
      return {
        json(body: unknown) {
          asked.push(["json", body]);
          return undefined;
        },
      };
    },
  };
}

afterEach(() => {
  resetEditionState();
});

describe("oneHttpRoute", () => {
  it("is POST /test-ee-route, open to anyone", () => {
    const { handler, calls, ...declared } = oneHttpRoute();
    expect(declared).toEqual({
      method: "post",
      path: "/test-ee-route",
      access: { kind: "public" },
    });
    expect(typeof handler).toBe("function");
    expect(calls).toEqual([]);
  });

  it("is a plain object, so a spread varies one declaration", () => {
    const fake = oneHttpRoute();
    expect(Object.getPrototypeOf(fake)).toBe(Object.prototype);
    const asGet = { ...fake, method: "get" as const };
    expect(asGet.method).toBe("get");
    expect(asGet.path).toBe("/test-ee-route");
    expect(asGet.calls).toBe(fake.calls);
  });

  it("handler answers 200 { ok: true } and records { req, caller } in call order", () => {
    const fake = oneHttpRoute();
    const firstReq = { n: 1 };
    const firstCaller = { caller: "first" };
    const secondReq = { n: 2 };
    const first = recordingResponse();
    const second = recordingResponse();
    fake.handler(firstReq, first, firstCaller);
    fake.handler(secondReq, second, undefined);
    expect(first.asked).toEqual([
      ["status", 200],
      ["json", { ok: true }],
    ]);
    expect(second.asked).toEqual(first.asked);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.req).toBe(firstReq);
    expect(fake.calls[0]?.caller).toBe(firstCaller);
    expect(fake.calls[1]?.req).toBe(secondReq);
    expect(fake.calls[1]?.caller).toBeUndefined();
  });

  it("each call returns a different object with its own call record", () => {
    const one = oneHttpRoute();
    const other = oneHttpRoute();
    expect(one).not.toBe(other);
    expect(one.calls).not.toBe(other.calls);
    one.handler({}, recordingResponse(), undefined);
    expect(one.calls).toHaveLength(1);
    expect(other.calls).toHaveLength(0);
  });

  it("plugged in: the HTTP route slot holds that very item", async () => {
    const fake = oneHttpRoute();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(httpRouteBundleSlot, [fake]);
    });
    expect(hasExtension(httpRouteBundleSlot)).toBe(true);
    expect(getExtensionBundle(httpRouteBundleSlot)).toHaveLength(1);
    expect(getExtensionBundle(httpRouteBundleSlot)[0]).toBe(fake);
  });
});
