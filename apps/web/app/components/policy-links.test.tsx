import type { policyLinksEndPoint, WebFragmentProps } from "@matchwire/edition";
import type { LegalDocumentKind } from "@matchwire/schema";
import type { ComponentType, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { EntranceFrame } from "./auth/entrance";
import { PolicyLinksContext } from "./policy-links";
import { PublicChrome } from "./public-chrome";

const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));

vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

afterEach(() => {
  table.components = {};
});

/** A module's link, which says how many props it was handed. */
function ModuleLink(props: WebFragmentProps<typeof policyLinksEndPoint>) {
  return <a href="/module">{`module ${Object.keys(props).length}`}</a>;
}

const MODULE_LINK = '<a href="/module">module 0</a>';

const withModuleLink = () => {
  table.components = { "policy-links.end": ModuleLink as ComponentType<never> };
};

const TERMS = { kind: "terms", url: "https://operator.example/terms" } as const;
const PRIVACY = { kind: "privacy", url: "https://operator.example/privacy" } as const;

type Documents = readonly { kind: LegalDocumentKind; url: string }[];

const FRAMES: Record<string, (policyLinks?: boolean) => ReactNode> = {
  EntranceFrame: (policyLinks) => (
    <EntranceFrame policyLinks={policyLinks}>
      <p>Body</p>
    </EntranceFrame>
  ),
  PublicChrome: (policyLinks) => (
    <PublicChrome signInHref="/signin" policyLinks={policyLinks}>
      <main />
    </PublicChrome>
  ),
};

function render(frame: ReactNode, documents: Documents | undefined): string {
  const Stub = createRoutesStub([{ path: "/", Component: () => frame }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <PolicyLinksContext.Provider value={documents}>
        <Stub initialEntries={["/"]} />
      </PolicyLinksContext.Provider>
    </I18nextProvider>,
  );
}

/** Every new-tab link of the page: its address, `rel` and text, in reading order. */
function newTabLinks(markup: string) {
  return [...markup.matchAll(/<a ([^>]*target="_blank"[^>]*)>(.*?)<\/a>/g)].map(
    ([, attributes = "", content = ""]) => ({
      href: /href="([^"]*)"/.exec(attributes)?.[1],
      rel: /rel="([^"]*)"/.exec(attributes)?.[1],
      text: content.replace(/<[^>]*>/g, ""),
    }),
  );
}

/** What the row of policy links holds, or `undefined` when there is no row. */
function rowOf(markup: string): string | undefined {
  return /<(p|footer)[^>]*data-testid="policy-links"[^>]*>(.*?)<\/\1>/.exec(markup)?.[2];
}

const rel = "noopener noreferrer";
const termsLink = { href: TERMS.url, rel, text: "利用規約（新しいタブで開きます）" };
const privacyLink = {
  href: PRIVACY.url,
  rel,
  text: "プライバシーポリシー（新しいタブで開きます）",
};

describe.each(Object.entries(FRAMES))("policy links in %s", (_name, frame) => {
  it("links to every configured document, terms first, in a new tab without a referrer", () => {
    expect(newTabLinks(render(frame(), [TERMS, PRIVACY]))).toEqual([termsLink, privacyLink]);
  });

  it("draws one link when the operator configured one document", () => {
    expect(newTabLinks(render(frame(), [PRIVACY]))).toEqual([privacyLink]);
  });

  it("adds no element when no document is configured or the page opts out", () => {
    const without = render(frame(false), []);
    expect(render(frame(), [])).toBe(without);
    expect(render(frame(false), [TERMS, PRIVACY])).toBe(without);
  });

  it.each([
    ["two documents", [TERMS, PRIVACY]],
    ["one document", [PRIVACY]],
  ])("ends the row with a module's link after %s and changes nothing else", (_case, documents) => {
    const without = render(frame(), documents);
    withModuleLink();
    const markup = render(frame(), documents);
    expect(markup.split(MODULE_LINK)).toHaveLength(2);
    expect(rowOf(markup)?.endsWith(`</a>${MODULE_LINK}`)).toBe(true);
    expect(markup.replace(MODULE_LINK, "")).toBe(without);
  });

  it("draws the row for a module's link alone when no document is configured", () => {
    withModuleLink();
    expect(rowOf(render(frame(), []))).toBe(MODULE_LINK);
  });

  it("leaves a module's link out where the page opts out or the document has no root data", () => {
    const without = render(frame(false), []);
    withModuleLink();
    expect(render(frame(false), [TERMS, PRIVACY])).toBe(without);
    expect(render(frame(), undefined)).toBe(without);
  });
});
