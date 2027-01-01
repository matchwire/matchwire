import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { maskEmailAddresses } from "./email-delivery";

describe("maskEmailAddresses", () => {
  it.each([
    ["550 5.1.1 <someone@example.com>: rejected", "550 5.1.1 <[email]>: rejected"],
    ["a.b+c@mail.example.co.jp,d@example.com", "[email],[email]"],
    ["interview_reminder@2 failed", "interview_reminder@2 failed"],
    ["a@b@example.com@c", "a@[email]@c"],
    ["@example.com a@.com a@com. a@..", "@example.com a@.com a@com. a@.."],
    ["a@...", "[email]"],
  ])("masks %j as %j", (text, masked) => {
    expect(maskEmailAddresses(text)).toBe(masked);
  });

  it("masks what the shape alone matches, tried from every character (property)", () => {
    const shape = /[^\s<>()[\]:;,"@]+@[^\s<>()[\]:;,"@]+\.[^\s<>()[\]:;,"@]+/g;
    const unit = fc.constantFrom("a", "é", "😀", ".", ".", "@", "@", " ", "<", ">", ":", "\n");
    fc.assert(
      fc.property(fc.string({ unit, maxLength: 40 }), (text) => {
        expect(maskEmailAddresses(text)).toBe(text.replace(shape, "[email]"));
      }),
      { numRuns: 2_000 },
    );
  });

  // Two lengths are compared with each other, so the speed of the machine cancels
  // out: a text 16 times as long takes about 16 times as long to mask, and would
  // take 256 times as long if the time grew with the square of the length.
  it.each([
    ["no @", (length: number) => "!".repeat(length)],
    ["an @ after every character", (length: number) => "a@".repeat(length / 2)],
    [
      "a domain part without a dot",
      (length: number) => `${"a".repeat(length / 2)}@${"b".repeat(length / 2)}`,
    ],
  ])("masks a long text with %s in time that follows its length", (_name, textOf) => {
    const fastest = (text: string) => {
      const times = Array.from({ length: 5 }, () => {
        const startedAt = performance.now();
        maskEmailAddresses(text);
        return performance.now() - startedAt;
      });
      return Math.min(...times);
    };
    const short = textOf(4 * 1024);
    const long = textOf(64 * 1024);
    fastest(short);
    expect(fastest(long) / fastest(short)).toBeLessThan(64);
  });
});
