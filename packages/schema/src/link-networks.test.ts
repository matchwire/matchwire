import { describe, expect, it } from "vitest";
import { socialProfileSchema } from "./candidate";
import { linkUrlToSocialProfile, normalizeLinkUrl, parseLinkUrl } from "./link-networks";

describe("parseLinkUrl known networks", () => {
  it.each([
    ["https://github.com/yamada", "github", "GitHub", "GH", "yamada"],
    ["https://x.com/yamada", "x", "X", "X", "yamada"],
    ["https://twitter.com/yamada", "x", "X", "X", "yamada"],
    ["https://linkedin.com/in/yamada", "linkedin", "LinkedIn", "in", "yamada"],
    ["https://zenn.dev/yamada", "zenn", "Zenn", "Z", "yamada"],
    ["https://qiita.com/yamada", "qiita", "Qiita", "Q", "yamada"],
    ["https://note.com/yamada", "note", "note", "n", "yamada"],
  ])("%s → %s", (url, network, displayName, monogram, username) => {
    expect(parseLinkUrl(url)).toEqual({
      kind: "network",
      network,
      displayName,
      monogram,
      username,
      host: new URL(url).hostname,
      url: new URL(url).href,
    });
  });

  it("strips www. before matching", () => {
    const parsed = parseLinkUrl("https://www.github.com/yamada");
    expect(parsed).toMatchObject({ kind: "network", network: "github", username: "yamada" });
    expect(parsed?.kind === "network" && parsed.host).toBe("github.com");
  });

  it("matches subdomains by a dot-prefixed host suffix", () => {
    expect(parseLinkUrl("https://gist.github.com/yamada")).toMatchObject({
      kind: "network",
      network: "github",
      username: "yamada",
    });
  });

  it("stores LinkedIn URLs outside /in/ without deriving a username", () => {
    const parsed = parseLinkUrl("https://linkedin.com/company/acme");
    expect(parsed).toMatchObject({ kind: "network", network: "linkedin" });
    expect(parsed?.kind === "network" ? parsed.username : "sentinel").toBeUndefined();
  });

  it("omits usernames for known networks without a path", () => {
    const parsed = parseLinkUrl("https://github.com/");
    expect(parsed?.kind).toBe("network");
    expect(parsed?.kind === "network" ? parsed.username : "sentinel").toBeUndefined();
  });

  it("normalizes host case and surrounding whitespace", () => {
    expect(parseLinkUrl("  https://GitHub.com/Yamada  ")).toMatchObject({
      kind: "network",
      network: "github",
      username: "Yamada", // Preserve the segment verbatim; do not normalize it.
    });
  });
});

describe("parseLinkUrl general and invalid URLs", () => {
  it("returns site kind and domain for ordinary URLs", () => {
    expect(parseLinkUrl("https://blog.example.com/entry/1")).toEqual({
      kind: "site",
      host: "blog.example.com",
      url: "https://blog.example.com/entry/1",
    });
  });

  it("treats unrelated hosts containing github as ordinary sites", () => {
    expect(parseLinkUrl("https://mygithub.com/yamada")).toMatchObject({ kind: "site" });
    expect(parseLinkUrl("https://github.com.evil.example/yamada")).toMatchObject({ kind: "site" });
  });

  it.each(["ftp://example.com/x", "javascript:alert(1)", "mailto:a@example.com"])(
    "returns null for non-HTTP(S) scheme %s",
    (url) => {
      expect(parseLinkUrl(url)).toBeNull();
    },
  );

  it.each(["", "not a url", "example.com"])("returns null for invalid URL %j", (url) => {
    expect(parseLinkUrl(url)).toBeNull();
  });
});

describe("linkUrlToSocialProfile maps into the existing schema", () => {
  it("maps known networks to canonical ID, username and URL", () => {
    expect(linkUrlToSocialProfile("https://github.com/yamada")).toEqual({
      network: "github",
      username: "yamada",
      url: "https://github.com/yamada",
    });
  });

  it("stores known networks with just network and URL when the username is unknown", () => {
    expect(linkUrlToSocialProfile("https://linkedin.com/feed")).toEqual({
      network: "linkedin",
      url: "https://linkedin.com/feed",
    });
  });

  it("maps general URLs to the web network", () => {
    expect(linkUrlToSocialProfile("https://blog.example.com/")).toEqual({
      network: "web",
      url: "https://blog.example.com/",
    });
  });

  it("returns null for invalid URLs", () => {
    expect(linkUrlToSocialProfile("not a url")).toBeNull();
  });

  it.each([
    "https://github.com/yamada",
    "https://x.com/yamada",
    "https://linkedin.com/in/yamada",
    "https://linkedin.com/company/acme",
    "https://zenn.dev/yamada",
    "https://qiita.com/yamada",
    "https://note.com/yamada",
    "http://blog.example.com/entry/1",
  ])("returns a value compatible with socialProfileSchema for %s", (url) => {
    const profile = linkUrlToSocialProfile(url);
    expect(profile).not.toBeNull();
    expect(socialProfileSchema.parse(profile)).toEqual(profile);
  });
});

describe("normalizeLinkUrl duplicate keys for editing and importing links", () => {
  it("normalizes through URL.href and preserves invalid legacy values byte for byte", () => {
    expect(normalizeLinkUrl(" https://EXAMPLE.com/path ")).toBe("https://example.com/path");
    expect(normalizeLinkUrl("legacy profile coordinate")).toBe("legacy profile coordinate");
  });
});
