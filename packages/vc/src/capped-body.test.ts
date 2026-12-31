import { describe, expect, it, vi } from "vitest";
import { readBodyCapped } from "./capped-body";

const CAP = 8;

/** A body that hands over `chunks` one read at a time, and records how it was used. */
function chunkedBody(chunks: readonly number[]) {
  const cancelled = vi.fn();
  let served = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const size = chunks[served];
        if (size === undefined) {
          controller.close();
          return;
        }
        served += 1;
        controller.enqueue(new Uint8Array(size).fill(served));
      },
      cancel: cancelled,
    },
    { highWaterMark: 0 },
  );
  return { body, cancelled, served: () => served };
}

const headers = (length?: string) => new Headers(length ? { "content-length": length } : {});

describe("readBodyCapped", () => {
  it("joins the chunks of a body that fits, up to the cap itself", async () => {
    const { body } = chunkedBody([3, 5]);
    expect(await readBodyCapped({ headers: headers(), body }, CAP)).toEqual(
      new Uint8Array([1, 1, 1, 2, 2, 2, 2, 2]),
    );
  });

  it("reads a missing body as empty", async () => {
    expect(await readBodyCapped({ headers: headers(), body: null }, CAP)).toEqual(
      new Uint8Array(0),
    );
  });

  it.each([
    { length: "no Content-Length", declared: undefined },
    { length: "a Content-Length that is too small", declared: "1" },
  ])("stops at the cap with $length and cancels the rest", async ({ declared }) => {
    const { body, cancelled, served } = chunkedBody([5, 5, 5, 5]);
    expect(await readBodyCapped({ headers: headers(declared), body }, CAP)).toBeNull();
    expect(served()).toBe(2);
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("reads nothing of a body whose Content-Length is over the cap", async () => {
    const { body, cancelled, served } = chunkedBody([1]);
    expect(await readBodyCapped({ headers: headers(String(CAP + 1)), body }, CAP)).toBeNull();
    expect(served()).toBe(0);
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("throws what the stream threw", async () => {
    const failure = new Error("line dropped");
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.error(failure),
    });
    await expect(readBodyCapped({ headers: headers(), body }, CAP)).rejects.toBe(failure);
  });
});
