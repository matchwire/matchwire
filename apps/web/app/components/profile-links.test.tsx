import type { CandidateProfile } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import enProfileCatalog from "../locales/en/profile.json";
import jaProfileCatalog from "../locales/ja/profile.json";
import zhHansProfileCatalog from "../locales/zh-Hans/profile.json";
import zhHantProfileCatalog from "../locales/zh-Hant/profile.json";
import { LinksSection } from "./profile-links";

/**
 * Known networks render a monogram and username; generic URLs render a proxied
 * favicon and domain; legacy rows fall back to plain text. The browser suite
 * owns add/remove interaction (ADR-0057).
 */

const basics: CandidateProfile["basics"] = { name: "Hana Smith" };

function renderLinks(current: CandidateProfile["basics"] = basics): string {
  const Stub = createRoutesStub([
    {
      path: "/profile",
      Component: () => <LinksSection basics={current} version={1} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/profile"]} />
    </I18nextProvider>,
  );
}

describe("LinksSection static render", () => {
  it.each([
    ["en", enProfileCatalog],
    ["ja", jaProfileCatalog],
    ["zh-Hans", zhHansProfileCatalog],
    ["zh-Hant", zhHantProfileCatalog],
  ] as const)("uses an occupation-neutral HTTPS example for %s", (_locale, catalog) => {
    const placeholder = catalog.editor.links.placeholder;
    expect(placeholder).toMatch(/^https:\/\/[a-z0-9.-]+\//i);
    expect(placeholder).not.toMatch(/github(?:\.com)?/i);
  });

  it("provides an occupation-neutral Japanese link placeholder", () => {
    const markup = renderLinks();
    expect(markup).toContain('placeholder="https://portfolio.example.com/やブログのURL"');
  });

  it("shows GitHub URLs with a monogram, network name and @username", () => {
    const markup = renderLinks({
      ...basics,
      profiles: [{ network: "github", username: "yamada", url: "https://github.com/yamada" }],
    });
    expect(markup).toContain(">GH</span>");
    expect(markup).toContain("GitHub");
    expect(markup).toContain("@yamada");
    expect(markup).toContain('href="https://github.com/yamada"');
    expect(markup).toContain('rel="noreferrer"');
    // Known networks use local monograms rather than the favicon proxy.
    expect(markup).not.toContain("/api/favicon");
  });

  it("shows generic URLs with a same-origin proxied favicon and domain", () => {
    const markup = renderLinks({
      ...basics,
      profiles: [{ network: "web", url: "https://blog.example.com/entry" }],
    });
    expect(markup).toContain('src="/api/favicon?domain=blog.example.com"');
    expect(markup).toContain("blog.example.com");
    // Images must never reference an external domain directly.
    expect(markup).not.toContain('src="https://');
  });

  it("shows basics.url first with matching formatting and a delete button", () => {
    const markup = renderLinks({ ...basics, url: "https://hanako.example.com/" });
    expect(markup).toContain('data-testid="links-basics-url"');
    expect(markup).toContain('data-testid="links-basics-url-remove"');
    expect(markup).toContain('src="/api/favicon?domain=hanako.example.com"');
  });

  it("falls back to plain text for legacy three-field rows without URLs", () => {
    const markup = renderLinks({
      ...basics,
      profiles: [{ network: "My website", username: "hanako" }],
    });
    expect(markup).toContain("My website");
    expect(markup).toContain("@hanako");
    expect(markup).not.toContain("/api/favicon");
    expect(markup).not.toContain("mono-badge");
  });

  it("shows empty-state copy without a formatting footnote", () => {
    const markup = renderLinks();
    expect(markup).toContain("ブログ・ポートフォリオなどのURLを追加できます。");
    expect(markup).not.toContain("アイコンとユーザー名で表示します");
    expect(markup).toContain('data-testid="links-url-input"');
    expect(markup).toContain("リンクを足す");
  });
});
