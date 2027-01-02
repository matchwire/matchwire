import type { AddressInfo } from "node:net";
import { IMPORT_DOCUMENT_MAX_BYTES, IMPORT_PASTE_MAX_CHARS } from "@matchwire/schema";
import express from "express";
import { describe, expect, it } from "vitest";
import {
  MATERIAL_REQUEST_BYTES,
  EDITION_RAW_BODY_MAX_BYTES,
  JSON_STRING_MAX_BYTES_PER_CODE_UNIT,
  MCP_ENVELOPE_HEADROOM_BYTES,
  MCP_JSON_BODY_LIMIT_BYTES,
  REST_JSON_BODY_LIMIT_BYTES,
} from "./body-limits";
import { MAX_RESEND_EVENT_BYTES } from "./resend-webhook";

/** POST `body` to a one-route app carrying `parser`, and answer the status. */
async function statusFor(parser: express.RequestHandler, body: string): Promise<number> {
  const app = express();
  app.use(parser);
  app.post("/", (_req, res) => {
    res.json({ ok: true });
  });
  // The 413 arrives as an unhandled parser error; express's default handler
  // logs the stack, which is noise here and nothing this test asserts on.
  app.use(((error, _req, res, _next) => {
    res.status(error.status ?? 500).end();
  }) as express.ErrorRequestHandler);
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    return res.status;
  } finally {
    server.close();
  }
}

/** A JSON body of exactly `target` bytes. */
function bodyOfExactly(target: number): string {
  const empty = JSON.stringify({ p: "" });
  return JSON.stringify({ p: "x".repeat(target - Buffer.byteLength(empty)) });
}

describe("body-limits", () => {
  it("clears the arithmetic floor a script-independent paste needs", () => {
    // The defect this file closes was never a wrong number — it was the
    // ABSENCE of a second number to compare against, so an unbounded floor
    // ("180 KB gets through") would stay green with the limit at 10 MB and
    // guard nothing. This floor is between two named constants: raising
    // IMPORT_PASTE_MAX_CHARS without revisiting the transport turns it red.
    const floor =
      IMPORT_PASTE_MAX_CHARS * JSON_STRING_MAX_BYTES_PER_CODE_UNIT + MCP_ENVELOPE_HEADROOM_BYTES;
    expect(floor).toBe(364_096);
    expect(MCP_JSON_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(floor);
  });

  it("is the FIRST 128 KiB boundary above that floor, not merely somewhere above it", () => {
    // `>= floor` leaves the value free — 10 MiB clears it too, and a transport
    // buffer nobody chose is the exact thing this file exists to prevent. So
    // pin the DERIVATION rather than the digits: this goes red both when the
    // seat is raised without a reason and when IMPORT_PASTE_MAX_CHARS moves
    // and nobody re-derives the seat. Measured, not assumed: a wire test that
    // sends `MCP_JSON_BODY_LIMIT_BYTES` bytes is parameterized on the constant
    // and stays green through any change to it.
    const floor =
      IMPORT_PASTE_MAX_CHARS * JSON_STRING_MAX_BYTES_PER_CODE_UNIT + MCP_ENVELOPE_HEADROOM_BYTES;
    const boundary = 128 * 1024;
    expect(MCP_JSON_BODY_LIMIT_BYTES).toBe(Math.ceil(floor / boundary) * boundary);
    expect(MCP_JSON_BODY_LIMIT_BYTES).toBe(393_216);
  });

  it("measures 6 as the real worst-case cost of one UTF-16 code unit", () => {
    // JSON_STRING_MAX_BYTES_PER_CODE_UNIT is a CLAIM about JSON serialization,
    // and `expect(X).toBe(6)` would only restate it. Sweep every code unit and
    // let the measurement set the bar: 3 (the BMP CJK figure the eye reaches
    // for) would leave a control-character paste refused exactly as before.
    let worst = 0;
    for (let unit = 0; unit <= 0xffff; unit++) {
      worst = Math.max(worst, Buffer.byteLength(JSON.stringify(String.fromCharCode(unit))) - 2);
    }
    expect(worst).toBe(6);
    expect(JSON_STRING_MAX_BYTES_PER_CODE_UNIT).toBe(worst);
    // And the direction that makes it matter: a C0 control character costs MORE
    // on the wire than the CJK character the 3-byte reading was sized on.
    expect(Buffer.byteLength(JSON.stringify(String.fromCharCode(0)))).toBeGreaterThan(
      Buffer.byteLength(JSON.stringify("あ")),
    );
  });

  it("keeps the headroom above a real register_material envelope", () => {
    const envelope = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "register_material",
        arguments: {
          personId: "00000000-0000-4000-8000-000000000000",
          pastedText: "",
        },
      },
    });
    expect(Buffer.byteLength(envelope)).toBeLessThan(MCP_ENVELOPE_HEADROOM_BYTES);
  });

  it("restates body-parser's default in REST_JSON_BODY_LIMIT_BYTES without moving it", async () => {
    // The constant's docblock claims naming the default changes no behavior.
    // That is checkable, so check it: a BARE parser must accept and refuse at
    // exactly the same byte as ours. `100 * 1000` — the reading the unit
    // suffix invites — would fail here.
    expect(REST_JSON_BODY_LIMIT_BYTES).toBe(100 * 1024);
    // Seating this parser would delete the comparison it exists to make.
    // unlimited-body: the invisible default is the SUBJECT here, not an oversight
    const bare = express.json();
    expect(await statusFor(bare, bodyOfExactly(REST_JSON_BODY_LIMIT_BYTES))).toBe(200);
    expect(await statusFor(bare, bodyOfExactly(REST_JSON_BODY_LIMIT_BYTES + 1))).toBe(413);
  });

  it("gives an EE module's raw route no more than the core's own unauthenticated raw seat", () => {
    // A bundle route may be open to anyone, so its ceiling is the largest
    // seat the core already gives an unauthenticated caller, to the byte.
    expect(EDITION_RAW_BODY_MAX_BYTES).toBe(1024 * 1024);
    expect(EDITION_RAW_BODY_MAX_BYTES).toBeLessThanOrEqual(MAX_RESEND_EVENT_BYTES);
  });

  it("sits below the unauthenticated raw seats and above the limit of an EE module's JSON route", () => {
    // Ordering, not magnitude: the MCP seat must be the loosest of the routed
    // parsers WITHOUT reaching the 1 MiB an unauthenticated caller already
    // gets — at the core's own raw seat, and at the most a bundle route may
    // declare — so this raises no route above an existing seat.
    expect(REST_JSON_BODY_LIMIT_BYTES).toBeLessThan(MCP_JSON_BODY_LIMIT_BYTES);
    expect(MCP_JSON_BODY_LIMIT_BYTES).toBeLessThan(MAX_RESEND_EVENT_BYTES);
    expect(MCP_JSON_BODY_LIMIT_BYTES).toBeLessThan(EDITION_RAW_BODY_MAX_BYTES);
  });
});

it("budgets one standard Base64 document plus 16 KiB and no more", () => {
  expect(MATERIAL_REQUEST_BYTES).toBe(4 * Math.ceil(IMPORT_DOCUMENT_MAX_BYTES / 3) + 16 * 1024);
});
