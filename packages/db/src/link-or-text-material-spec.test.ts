import {
  IMPORT_PASTE_MAX_CHARS,
  importPastedContentSchema,
  pastedTextLabel,
} from "@matchwire/schema";
import { PRIVATE_USE_HOSTNAMES } from "@matchwire/vc";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { linkOrTextMaterialSpec } from "./profile-import-sources";

describe("linkOrTextMaterialSpec — the URL arm", () => {
  it("accepts an https URL and carries it as BOTH the ref and the label", () => {
    const built = linkOrTextMaterialSpec({ kind: "url", url: "https://example.com/portfolio" });
    expect(built).toEqual({
      ok: true,
      spec: {
        kind: "url",
        ref: "https://example.com/portfolio",
        label: "https://example.com/portfolio",
      },
    });
  });

  // Finite, closed sets sampled WITH replacement by a generator are tables
  // wearing a property's clothes: `numRuns: 30` over six constants reruns the
  // same six inputs and reports one test. As tables they report per case, and
  // a failure names the case instead of a shrunk counterexample.
  it.each(["http", "ftp", "file", "javascript", "data", "gopher"])(
    "refuses the %s scheme as invalid_url",
    (scheme) => {
      const built = linkOrTextMaterialSpec({ kind: "url", url: `${scheme}://example.com/cv` });
      expect(built).toEqual({ ok: false, reason: "invalid_url" });
    },
  );

  it.each([
    "https://localhost/cv",
    "https://127.0.0.1/cv",
    "https://0.0.0.0/cv",
    "https://10.0.0.5/cv",
    "https://192.168.1.20/cv",
    "https://172.16.4.4/cv",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/cv",
  ])("refuses the loopback/private-range host %s as invalid_url", (url) => {
    expect(linkOrTextMaterialSpec({ kind: "url", url })).toEqual({
      ok: false,
      reason: "invalid_url",
    });
  });

  it.each([
    "https://nas.local/cv.pdf",
    "https://printer.local./cv.pdf",
    "https://printer.local../cv.pdf",
    "https://169.254.169.254../cv.pdf",
    "https://files.internal/cv.pdf",
    "https://nas/cv.pdf",
  ])("refuses the private-use or dotless host %s as invalid_url", (url) => {
    expect(linkOrTextMaterialSpec({ kind: "url", url })).toEqual({
      ok: false,
      reason: "invalid_url",
    });
  });

  it.each([
    "https://user:secret@example.com/cv",
    "https://user@example.com/cv",
    "not a url at all",
    "",
    "//example.com/cv",
  ])("refuses the credential-bearing or malformed URL %j as invalid_url", (url) => {
    expect(linkOrTextMaterialSpec({ kind: "url", url })).toEqual({
      ok: false,
      reason: "invalid_url",
    });
  });

  it("accepts a generated public https URL, carrying it verbatim as BOTH the ref and the label", () => {
    // The arm's only acceptance PROPERTY: the hardcoded example at the top of
    // this describe is one input, not a claim about the class.
    fc.assert(
      fc.property(
        fc
          .webUrl({ validSchemes: ["https"], withQueryParameters: true, withFragments: true })
          // Mirror the guard's name side off its own exported list rather than
          // guessing: `fc.webUrl` emits two- and three-letter TLDs, so it
          // reaches `.alt` and `.lan` roughly once per 200 executions of this
          // property — a live flake, not a speculative pin.
          .filter((url) => {
            const host = new URL(url).hostname.replace(/\.$/, "");
            if (!host.includes(".")) return false;
            return !PRIVATE_USE_HOSTNAMES.some((t) => host === t || host.endsWith(`.${t}`));
          }),
        (url) => {
          expect(linkOrTextMaterialSpec({ kind: "url", url })).toEqual({
            ok: true,
            spec: { kind: "url", ref: url, label: url },
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("refuses arbitrary junk outright, never with one of the paste arm's reasons", () => {
    // The whole refusal is asserted. The overload's return type already fixes the reason of a
    // refusal, so a check of that reason alone could not fail.
    fc.assert(
      fc.property(
        fc.string().filter((junk) => !junk.toLowerCase().startsWith("https:")),
        (junk) => {
          expect(linkOrTextMaterialSpec({ kind: "url", url: junk })).toEqual({
            ok: false,
            reason: "invalid_url",
          });
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("linkOrTextMaterialSpec — the paste arm", () => {
  it("normalizes CRLF, trims, and derives the label from the first non-blank line", () => {
    const built = linkOrTextMaterialSpec({
      kind: "pasted_text",
      content: "\r\n\r\n  Senior Engineer\r\nAcme Corp 2020-2024\r\n  ",
    });
    expect(built).toEqual({
      ok: true,
      spec: {
        kind: "pasted_text",
        ref: "",
        label: "Senior Engineer",
        content: "Senior Engineer\nAcme Corp 2020-2024",
      },
    });
    // No transport artifact survives into the row.
    expect(built.ok && built.spec.content).not.toContain("\r");
  });

  it("labels every accepted paste exactly as pastedTextLabel does", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 400 }), (raw) => {
        const built = linkOrTextMaterialSpec({ kind: "pasted_text", content: raw });
        const canonical = raw.replace(/\r\n/g, "\n").trim();
        if (canonical === "") {
          expect(built).toEqual({ ok: false, reason: "blank_paste" });
          return;
        }
        expect(built).toEqual({
          ok: true,
          spec: {
            kind: "pasted_text",
            ref: "",
            label: pastedTextLabel(canonical),
            content: canonical,
          },
        });
      }),
      { numRuns: 100 },
    );
  });

  it("refuses whitespace-only pastes as blank_paste", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[ \t\n]{0,40}$/).map((padding) => padding.replace(/\n/g, "\r\n")),
        (blank) => {
          expect(linkOrTextMaterialSpec({ kind: "pasted_text", content: blank })).toEqual({
            ok: false,
            reason: "blank_paste",
          });
        },
      ),
      { numRuns: 50 },
    );
  });

  it("accepts exactly the ceiling and refuses one character past it", () => {
    const atCeiling = "x".repeat(IMPORT_PASTE_MAX_CHARS);
    expect(linkOrTextMaterialSpec({ kind: "pasted_text", content: atCeiling }).ok).toBe(true);
    const overCeiling = "x".repeat(IMPORT_PASTE_MAX_CHARS + 1);
    expect(linkOrTextMaterialSpec({ kind: "pasted_text", content: overCeiling })).toEqual({
      ok: false,
      reason: "paste_too_long",
    });
  });

  it("measures the ceiling AFTER trimming, so surrounding whitespace never tips a valid paste over", () => {
    const padded = ` \n${"x".repeat(IMPORT_PASTE_MAX_CHARS)}\r\n `;
    expect(linkOrTextMaterialSpec({ kind: "pasted_text", content: padded }).ok).toBe(true);
  });

  it("agrees with importPastedContentSchema about where the boundary is (the write-time gate)", () => {
    // The builder splits the refusal into two reasons; the schema is the gate
    // the surviving content still passes inside createImportSources. A
    // disagreement would mean a spec the choke then rejects.
    for (const length of [0, 1, IMPORT_PASTE_MAX_CHARS, IMPORT_PASTE_MAX_CHARS + 1]) {
      const content = "x".repeat(length);
      const built = linkOrTextMaterialSpec({ kind: "pasted_text", content });
      expect(built.ok, `length ${length}`).toBe(
        importPastedContentSchema.safeParse(content).success,
      );
      if (built.ok) {
        expect(importPastedContentSchema.parse(built.spec.content)).toBe(built.spec.content);
      }
    }
  });
});
