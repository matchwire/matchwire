import type { ImportSourceErrorCode } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES } from "../i18n/config";
import { jaTestInstance, localeTestInstance } from "../i18n/test-instance";
import { byTestId, texts } from "../testing/markup-tree";
import { classesByTestId } from "../testing/tag-classes";
import { ImportRail, type ImportRailSourceView } from "./import-rail";

/**
 * Compact drawers expand by default only when the new-posting surface opts in.
 * Brief, company, and profile surfaces remain collapsed below the mock's
 * 1000px workspace breakpoint. Failed rows speak the cause-bucket vocabulary,
 * and the retry control renders only where the face opts in (every face with
 * rows: candidate, company, brief) AND the code is retryable.
 */

function renderRail(
  defaultExpanded?: boolean,
  allowPaste?: boolean,
  seat = { storageConfigured: true, acceptJson: false },
): string {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <ImportRail
          sources={[]}
          hasPending={false}
          {...seat}
          action="/jobs/new"
          {...(defaultExpanded === undefined ? {} : { defaultExpanded })}
          {...(allowPaste === undefined ? {} : { allowPaste })}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

const toggleOf = (markup: string): string => {
  // Attribute order moved with the Disclosure trigger injection; read the
  // whole opening tag instead of the prefix before the testid.
  const at = markup.indexOf('data-testid="import-drawer-toggle"');
  expect(at).toBeGreaterThan(-1);
  return markup.slice(markup.lastIndexOf("<button", at), markup.indexOf(">", at));
};

const trayOf = (markup: string): string => {
  const at = markup.indexOf('data-testid="import-tray"');
  expect(at).toBeGreaterThan(-1);
  return markup.slice(markup.lastIndexOf("<section", at), markup.indexOf(">", at));
};

describe("ImportRail drawer defaults", () => {
  it("opens the drawer below 1000px with defaultExpanded", () => {
    const markup = renderRail(true);
    expect(toggleOf(markup)).toContain('aria-expanded="true"');
    expect(trayOf(markup)).not.toContain("hidden");
  });

  it("uses coarse-hit-target with a 44px minimum independent of line height", () => {
    expect(toggleOf(renderRail())).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
  });

  it("starts collapsed when defaultExpanded is omitted", () => {
    const markup = renderRail();
    expect(toggleOf(markup)).toContain('aria-expanded="false"');
    expect(trayOf(markup)).toContain("hidden min-[1000px]:flex");
  });
});

describe("ImportRail heading", () => {
  it.each(SUPPORTED_LOCALES)("%s matches the candidate document library heading", (locale) => {
    // getResource reads the locale's own catalog, so a fallback cannot stand in for a missing value.
    const i18n = localeTestInstance(locale);
    const title: unknown = i18n.getResource(locale, "import", "title");
    expect(typeof title).toBe("string");
    expect(title).not.toBe("");
    expect(title).toBe(i18n.getResource(locale, "profile", "materials.title"));
  });

  it("uses one term for the collapsed heading, accessible name and wide heading", () => {
    const markup = renderRail();
    const title = jaTestInstance().getResource("ja", "import", "title");
    const toggleAt = markup.indexOf('data-testid="import-drawer-toggle"');
    const toggleBody = markup.slice(toggleAt, markup.indexOf("</button>", toggleAt));
    expect(toggleBody).toContain(`<strong class="text-meta">${title}</strong>`);
    expect(trayOf(markup)).toContain(`aria-label="${title}"`);
    const trayAt = markup.indexOf('data-testid="import-tray"');
    const heading = markup.slice(markup.indexOf("<p", trayAt), markup.indexOf("</p>", trayAt));
    expect(heading).toContain("lg:block");
    expect(heading.slice(heading.indexOf(">") + 1)).toBe(title);
  });
});

function failedSource(id: string, error: ImportSourceErrorCode): ImportRailSourceView {
  return {
    id,
    label: `cv-${id}.pdf`,
    status: "failed",
    error,
    // A settled row carries no worker stage.
    stage: null,
    draftCount: 0,
    resolvedCount: 0,
  };
}

function renderFailedRows(allowRetry: boolean, errors: ImportSourceErrorCode[]): string {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <ImportRail
          sources={errors.map((error, index) => failedSource(String(index), error))}
          hasPending={false}
          storageConfigured={true}
          {...(allowRetry ? { allowRetry } : {})}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

describe("ImportRail failure rows and retries", () => {
  it("offers retry for temporary and unknown errors but only text for unreadable content when allowRetry is set", () => {
    const markup = renderFailedRows(true, [
      "extraction_unavailable",
      "no_extractable_content",
      "extraction_failed",
    ]);
    expect(markup).toContain("しばらく待ってからもう一度お試しください");
    expect(markup).toContain("読み取れる内容が見つかりませんでした");
    expect(markup).toContain("読み込みに失敗しました。もう一度お試しください");
    // Retryable codes carry the control; the permanent verdict does not.
    expect(markup).toContain('data-testid="import-row-retry-0"');
    expect(markup).not.toContain('data-testid="import-row-retry-1"');
    expect(markup).toContain('data-testid="import-row-retry-2"');
  });

  it("applies coarse-hit-target directly to Remove and Retry without changing colors (D-276)", () => {
    const markup = renderFailedRows(true, ["extraction_unavailable"]);
    const remove = classesByTestId(markup, "import-row-remove-0");
    expect(remove).toEqual(expect.arrayContaining(["coarse-hit-target", "text-fg-muted"]));
    expect(remove).toContain("hover:underline");
    const retry = classesByTestId(markup, "import-row-retry-0");
    expect(retry).toEqual(
      expect.arrayContaining([
        "coarse-hit-target",
        "shrink-0",
        "text-wire-text",
        "hover:underline",
      ]),
    );
  });

  it("shows only the reason and next step for fetch_refused without retry", () => {
    const markup = renderFailedRows(true, ["fetch_refused"]);
    expect(markup).toContain("このサイトは自動取得を受け付けていません");
    // The next step points at the paste lane — a lane that now exists on every registration face.
    expect(markup).toContain("コピーして貼り付けでお試しください");
    expect(markup).not.toContain("import-row-retry-");
  });

  it("hides retry even for retryable errors when allowRetry is omitted", () => {
    const markup = renderFailedRows(false, ["extraction_unavailable", "extraction_failed"]);
    expect(markup).toContain('data-testid="import-row-error"');
    expect(markup).not.toContain("import-row-retry-");
  });

  it("offers employer retries for fetch_failed and storage_unavailable but only text for no_extractable_content, fetch_refused and unfetchable_url", () => {
    const markup = renderFailedRows(true, [
      "fetch_failed",
      "storage_unavailable",
      "no_extractable_content",
      "fetch_refused",
      "unfetchable_url",
    ]);
    // fetch_failed names what the bucket holds and the next step (R5).
    expect(markup).toContain(
      "ページを取得できませんでした。接続できないか、サイトがページを返していません。もう一度お試しください。",
    );
    expect(markup).toContain('data-testid="import-row-retry-0"');
    expect(markup).toContain('data-testid="import-row-retry-1"');
    expect(markup).not.toContain('data-testid="import-row-retry-2"');
    expect(markup).not.toContain('data-testid="import-row-retry-3"');
    expect(markup).not.toContain('data-testid="import-row-retry-4"');
  });
});

describe("ImportRail pasted content", () => {
  it("renders the paste textarea and staging button with allowPaste", () => {
    const markup = renderRail(undefined, true);
    expect(markup).toContain('data-testid="import-paste-input"');
    expect(markup).toContain('data-testid="import-paste-add"');
  });

  it("omits paste controls by default until the host opts in", () => {
    const markup = renderRail();
    expect(markup).not.toContain('data-testid="import-paste-input"');
    expect(markup).not.toContain('data-testid="import-paste-add"');
  });
});

// Goes in the pull request that supersedes D-269.
describe("ImportRail without object storage", () => {
  it("lists accepted formats without mentioning server storage configuration (D-269)", () => {
    // What stands where the file seat stands, above the URL box.
    const seat = (acceptJson: boolean) => {
      const rail = renderRail(true, true, { storageConfigured: false, acceptJson });
      const said = texts(byTestId(parseFragment(rail), "import-tray"));
      return said.slice(0, said.indexOf("URLを追加") + 1);
    };
    const retired = "the sentence on the server's storage setting is retired (D-269)";
    expect(seat(true), retired).toEqual([
      "資料",
      "ファイルを追加",
      "JSON Resume（resume.json）",
      "URLを追加",
    ]);
    expect(seat(false), retired).toEqual(["資料", "URLを追加"]);
  });
});

describe("ImportRail connections", () => {
  function renderConnectors(invalid: boolean): string {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () => (
          <ImportRail
            sources={[]}
            hasPending={false}
            storageConfigured={true}
            action="/jobs/new"
            acceptJson={false}
            connectors={[{ provider: "google_drive", connected: false, invalid }]}
          />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
  }

  it("places the connect or reconnect link alone at the row end with a coarse pointer target (D-212)", () => {
    for (const invalid of [false, true]) {
      const markup = renderConnectors(invalid);
      const tag =
        /<a[^>]*data-testid="connector-settings-link-google_drive"[^>]*>/.exec(markup)?.[0] ?? "";
      expect(tag, String(invalid)).toMatch(/class="[^"]*\binline-link\b/);
      expect(tag, String(invalid)).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      expect(tag, String(invalid)).toMatch(/class="[^"]*\binline-flex\b/);
      expect(tag, String(invalid)).toMatch(/class="[^"]*\btext-meta\b/);
    }
  });
});
