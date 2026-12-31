import { SUPPORTED_LOCALES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { labels, renderMailHtml } from "./render-mail-html";

const URL = "https://example.com/verify?token=abc123";

/** An auth-shaped text: the URL rides inside a paragraph, signature trails. */
const AUTH_TEXT = [
  `Open the following link to verify your email address:\n${URL}`,
  "The link expires in one hour.",
  "If you did not request this email, discard it.",
  "--\nmatchwire",
].join("\n\n");

/** A notification-shaped text: the URL stands as its own paragraph. */
const NOTIFICATION_TEXT = [
  "You have a new message.",
  URL,
  "You can change your notification preferences in the app settings.",
  "--\nmatchwire",
].join("\n\n");

/** A linkless text (self-host without a public web URL). */
const LINKLESS_TEXT = ["You have a new message.", "--\nmatchwire"].join("\n\n");

describe("renderMailHtml — the line equal to actionUrl becomes button + fallback + verbatim URL", () => {
  it.each([
    ["auth-shaped", AUTH_TEXT],
    ["notification-shaped", NOTIFICATION_TEXT],
  ])("%s text renders exactly one link, labeled, with the URL visible below", (_shape, text) => {
    const html = renderMailHtml({ text, locale: "ja", actionUrl: URL });
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain(`href="${URL.replaceAll("&", "&amp;")}"`);
    expect(html).toContain(labels.ja.button);
    expect(html).toContain(labels.ja.fallback);
    // The verbatim URL appears once as the href and once as visible text.
    expect(html.split(URL.replaceAll("&", "&amp;"))).toHaveLength(3);
  });

  it("the button comes only from actionUrl, never from the shape of a line", () => {
    const other = "https://other.example/page";
    const text = `${other}\n\nopen:\n${URL}\n\nagain:\n${URL}\n\n${other}\n\n--\nmatchwire`;
    // Without actionUrl, a line that is only a URL stays escaped text.
    const linkless = renderMailHtml({ text: `open:\n${URL}\n\n--\nmatchwire`, locale: "ja" });
    expect(linkless).not.toContain("<a ");
    expect(linkless).not.toContain(labels.ja.fallback);
    expect(linkless).toContain(URL.replaceAll("&", "&amp;"));
    // With actionUrl, only the first line equal to it becomes the one button;
    // a repeat of it and other URL-only lines stay text.
    const html = renderMailHtml({ text, locale: "ja", actionUrl: URL });
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html.match(/href="[^"]*"/g)).toEqual([`href="${URL.replaceAll("&", "&amp;")}"`]);
    expect(html.split(other)).toHaveLength(3);
    // An actionUrl that no line equals renders no button and does not throw.
    const missing = renderMailHtml({ text, locale: "ja", actionUrl: "https://example.com/absent" });
    expect(missing).not.toContain("<a ");
  });

  it("zero URL lines compose the same layout without a button", () => {
    const html = renderMailHtml({ text: LINKLESS_TEXT, locale: "ja" });
    expect(html).not.toContain("<a ");
    expect(html).not.toContain(labels.ja.fallback);
    expect(html).toContain("You have a new message.");
  });

  it("a URL mentioned inside a sentence is not the action line", () => {
    const text = `see https://example.com/inline for details\n\n--\nmatchwire`;
    const html = renderMailHtml({ text, locale: "en", actionUrl: "https://example.com/inline" });
    expect(html).not.toContain("<a ");
    expect(html).toContain("see https://example.com/inline for details");
  });
});

describe("renderMailHtml — layout", () => {
  it("carries the text wordmark and renders the trailing signature as the footer", () => {
    const html = renderMailHtml({ text: AUTH_TEXT, locale: "ja" });
    expect(html).toContain(">matchwire</span>");
    // The `--` separator is a plain-text convention; visual separation does its job.
    expect(html).not.toMatch(/>--</);
    expect(html.lastIndexOf("matchwire")).toBeGreaterThan(html.lastIndexOf("mw-card"));
  });

  it("keeps single newlines within a paragraph as line breaks", () => {
    const html = renderMailHtml({ text: "line one\nline two\n\n--\nmatchwire", locale: "en" });
    expect(html).toContain("line one<br />line two");
  });

  it("has complete four-locale button-label and fallback-line records", () => {
    for (const locale of SUPPORTED_LOCALES) {
      expect(Object.keys(labels[locale]).sort()).toEqual(["button", "fallback"]);
      expect(labels[locale].button.trim()).not.toBe("");
      expect(labels[locale].fallback.trim()).not.toBe("");
      const html = renderMailHtml({ text: NOTIFICATION_TEXT, locale, actionUrl: URL });
      expect(html).toContain(labels[locale].button);
      expect(html).toContain(labels[locale].fallback);
    }
  });
});

describe("renderMailHtml — no images, external references, or tracking", () => {
  it.each([
    ["with a link", NOTIFICATION_TEXT, URL],
    ["linkless", LINKLESS_TEXT, null],
  ])("%s: no <img>, src=, url(), or http beyond the mail's own link", (_shape, text, url) => {
    const html = renderMailHtml({
      text,
      locale: "en",
      ...(url === null ? {} : { actionUrl: url }),
    });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("src=");
    expect(html).not.toContain("url(");
    const withoutOwnLink = url === null ? html : html.replaceAll(url.replaceAll("&", "&amp;"), "");
    expect(withoutOwnLink).not.toContain("http");
  });
});

describe("renderMailHtml — escaping", () => {
  it("entity-encodes adversarial characters in URLs and variables", () => {
    const hostile = `https://example.com/reset?q=<x>&sig="a"&note='b'`;
    const text = `<script>alert("Acme & Co")</script> {orgName}:\n${hostile}\n\n--\nmatchwire`;
    const html = renderMailHtml({ text, locale: "en", actionUrl: hostile });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(&quot;Acme &amp; Co&quot;)&lt;/script&gt;");
    expect(html).toContain("{orgName}");
    expect(html).not.toContain(hostile);
    expect(html).toContain(escapeAll(hostile));
  });
});

function escapeAll(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

describe("renderMailHtml — JSON-LD head slot", () => {
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "EventReservation",
    reservationNumber: "mw-slot-1@matchwire",
  };

  it("leaves the output byte-identical when jsonLd is unset", () => {
    expect(renderMailHtml({ text: NOTIFICATION_TEXT, locale: "ja" })).toBe(
      renderMailHtml({ text: NOTIFICATION_TEXT, locale: "ja", jsonLd: undefined }),
    );
    expect(renderMailHtml({ text: NOTIFICATION_TEXT, locale: "ja" })).not.toContain("<script");
  });

  it("embeds exactly one application/ld+json script in <head> that parses back", () => {
    const html = renderMailHtml({ text: NOTIFICATION_TEXT, locale: "ja", jsonLd });
    expect(html.match(/<script/g)).toHaveLength(1);
    const match = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
    expect(match).not.toBeNull();
    expect(JSON.parse(match?.[1] ?? "")).toEqual(jsonLd);
    // In <head>, before the body's content.
    expect(html.indexOf("<script")).toBeLessThan(html.indexOf("</head>"));
  });

  it("escapes < to \\u003c so an embedded </script> cannot split the element", () => {
    const hostile = { note: '</script><script>alert("x")</script>' };
    const html = renderMailHtml({ text: NOTIFICATION_TEXT, locale: "en", jsonLd: hostile });
    // One opening tag, one closing tag — the payload never re-enters HTML.
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(html).toContain("\\u003c/script>\\u003cscript>");
    const match = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
    expect(JSON.parse(match?.[1] ?? "")).toEqual(hostile);
  });
});
