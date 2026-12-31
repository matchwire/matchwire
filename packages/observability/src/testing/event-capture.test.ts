import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  parseEnvelope,
  parseEnvelopeHeader,
  startEnvelopeSink,
  startProbeChild,
  startProbePeer,
} from "./event-capture";

const ENVELOPE = [
  JSON.stringify({ sent_at: "now", trace: { trace_id: "t" } }),
  JSON.stringify({ type: "event" }),
  JSON.stringify({ message: "one" }),
  JSON.stringify({ type: "transaction" }),
  JSON.stringify({ transaction: "POST /probe" }),
].join("\n");

describe("event capture test support", () => {
  it("pairs each item header with its payload and skips the envelope header", () => {
    expect(parseEnvelope(ENVELOPE)).toEqual([
      { type: "event", payload: { message: "one" } },
      { type: "transaction", payload: { transaction: "POST /probe" } },
    ]);
  });

  it("reads the envelope header from the first line alone", () => {
    expect(parseEnvelopeHeader(ENVELOPE)).toEqual({ sent_at: "now", trace: { trace_id: "t" } });
    expect(parseEnvelopeHeader("")).toEqual({});
  });

  it("reads plain and gzipped envelopes as text, so a marker scan sees both", async () => {
    const sink = await startEnvelopeSink();
    try {
      const url = sink.dsn.replace("probe@", "").replace(/\/1$/, "/api/1/envelope/");
      await fetch(url, { method: "POST", body: ENVELOPE });
      await fetch(url, {
        method: "POST",
        headers: { "content-encoding": "gzip" },
        body: gzipSync(ENVELOPE),
      });

      expect(sink.raw()).toEqual([ENVELOPE, ENVELOPE]);
      expect(sink.items().map(({ type }) => type)).toEqual([
        "event",
        "transaction",
        "event",
        "transaction",
      ]);
      expect(sink.envelopes()).toEqual([
        { header: { sent_at: "now", trace: { trace_id: "t" } }, items: parseEnvelope(ENVELOPE) },
        { header: { sent_at: "now", trace: { trace_id: "t" } }, items: parseEnvelope(ENVELOPE) },
      ]);
    } finally {
      await sink.close();
    }
  });

  it("answers any call to a peer with 200, and one naming a redirect with 302 to that path of the peer, and records each call", async () => {
    const peer = await startProbePeer();
    try {
      const response = await fetch(`${peer.origin}/any/path?k=v`, {
        method: "POST",
        headers: { "x-probe": "probe-header-mark" },
        body: "x",
      });
      const hop = await fetch(`${peer.origin}/hop`, {
        redirect: "manual",
        headers: { "x-probe-redirect": "/landed/path?k=v" },
      });

      expect(peer.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(response.status).toBe(200);
      expect(hop.status).toBe(302);
      expect(hop.headers.get("location")).toBe(`${peer.origin}/landed/path?k=v`);
      // What arrived, in order: method, path with its query, and the headers
      // the caller set — a copy, so a later call cannot change an earlier record.
      const received = peer.received();
      expect(received).toEqual([
        {
          connection: expect.any(Number),
          method: "POST",
          path: "/any/path?k=v",
          headers: expect.objectContaining({ "x-probe": "probe-header-mark" }),
          body: "x",
        },
        {
          connection: expect.any(Number),
          method: "GET",
          path: "/hop",
          headers: expect.objectContaining({ "x-probe-redirect": "/landed/path?k=v" }),
          body: "",
        },
      ]);
      received[0]!.headers["x-probe"] = "changed";
      expect(peer.received()[0]?.headers["x-probe"]).toBe("probe-header-mark");
    } finally {
      await peer.close();
    }
  });

  it("records a peer call's body, a gzipped one decompressed, each byte as one character", async () => {
    const peer = await startProbePeer();
    try {
      // Bytes no text encoding accepts around a mark, the way a protobuf body holds a string.
      const binary = Buffer.concat([
        Buffer.from([0x0a, 0xff, 0x80]),
        Buffer.from("probe-body-mark"),
        Buffer.from([0xfe]),
      ]);
      await fetch(`${peer.origin}/plain`, { method: "POST", body: binary });
      await fetch(`${peer.origin}/gzipped`, {
        method: "POST",
        headers: { "content-encoding": "gzip" },
        body: gzipSync(binary),
      });

      const bodies = peer.received().map(({ body }) => body);
      expect(bodies).toEqual([binary.toString("latin1"), binary.toString("latin1")]);
      expect(bodies[0]).toContain("probe-body-mark");
      expect(bodies[0]).toHaveLength(binary.length);
    } finally {
      await peer.close();
    }
  });

  it("runs a child with exactly the given environment and reads its port from a whole line", async () => {
    const child = await startProbeChild({
      cwd: process.cwd(),
      script: `
        if (Object.keys(process.env).some((name) => name !== "ONLY" && !name.startsWith("__"))) process.exit(3);
        process.stdout.write("REPORT=1\\nPORT=" + process.env.ONLY.slice(0, 2));
        setTimeout(() => process.stdout.write(process.env.ONLY.slice(2) + "\\n"), 50);
        process.stdin.resume().once("end", () => process.exit(0));
      `,
      env: { ONLY: "4242" },
    });

    try {
      expect(child.port).toBe(4242);
    } finally {
      await child.finish();
    }
  });

  it("rejects when the child dies before it listens", async () => {
    await expect(
      startProbeChild({ cwd: process.cwd(), script: "process.exit(7);", env: {} }),
    ).rejects.toThrow("probe child exited with 7");
  });
});
