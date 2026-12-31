import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance, localeTestInstance } from "../i18n/test-instance";
import type { ImportTraySourceView } from "../import-tray.server";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import { splitBeforeCount } from "./material-disclosure-controls";
import { MaterialsShelf, materialOpenHref } from "./materials-shelf";

function renderWithRouter(element: React.ReactElement): string {
  const Stub = createRoutesStub([{ path: "/profile", Component: () => element }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/profile"]} />
    </I18nextProvider>,
  );
}

/** What the count sentence's element holds: its markup, and the text a reader gets from it. */
function sharedCount(markup: string, id: string): { inner: string; text: string } {
  const inner = new RegExp(
    `data-testid="material-shared-${id}"[^>]*>(.*?)</span></span>`,
    "u",
  ).exec(markup)?.[1];
  if (inner === undefined) throw new Error("count sentence missing");
  const whole = `${inner}</span>`;
  return { inner: whole, text: whole.replace(/<[^>]*>/gu, "") };
}

function source(overrides: Partial<ImportTraySourceView>): ImportTraySourceView {
  return {
    id: crypto.randomUUID(),
    kind: "url",
    label: "https://example.com",
    status: "drafted",
    stage: null,
    error: null,
    draftCount: 2,
    resolvedCount: 2,
    sectionCounts: [],
    createdAt: "2026-08-01T09:00:00.000Z",
    thumbnailUrl: null,
    url: "https://example.com",
    hasFile: false,
    canShare: true,
    disclosure: { policy: "private", shares: [] },
    ...overrides,
  };
}

function shelf(sources: ImportTraySourceView[], storageConfigured = true): string {
  return renderWithRouter(
    <MaterialsShelf sources={sources} hasPending={false} storageConfigured={storageConfigured} />,
  );
}

function tagByTestId(markup: string, testId: string): { name: string; attributes: string } {
  const match = markup.match(new RegExp(`<([a-z]+)([^>]*data-testid="${testId}"[^>]*)>`, "u"));
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`${testId} tag missing`);
  }
  return { name: match[1], attributes: match[2] };
}

function expectNoStoredOriginalControls(markup: string, row: ImportTraySourceView) {
  expect(markup).not.toContain(`material-download-${row.id}`);
  expect(markup).not.toContain(`material-disclosure-${row.id}`);
  expect(markup).not.toContain(`material-disclosure-block-${row.id}`);
}

function expectMaterialActions(markup: string, row: ImportTraySourceView) {
  const actions = tagByTestId(markup, `material-actions-${row.id}`);
  expect(actions.name).toBe("div");
  expect(markup).toContain(`data-testid="material-disclosure-toggle-${row.id}"`);
  expect(markup).toContain(`data-testid="material-download-${row.id}"`);
  expect(classesByTestId(markup, `material-download-${row.id}`)).toEqual(
    expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
  );
  expect(markup).toContain(`aria-label="ダウンロード: ${row.label}"`);
}

describe("MaterialsShelf", () => {
  it("a ready URL card shows the thumbnail, the snapshot/live note, and opens the ORIGINAL URL", () => {
    const row = source({
      thumbnailUrl: "https://store.example.com/thumb.jpg?sig=abc",
      url: "https://portfolio.example.com/",
    });
    const markup = shelf([row]);
    expect(markup).toContain('data-testid="material-thumbnail"');
    expect(markup).toContain("https://store.example.com/thumb.jpg?sig=abc");
    expect(markup).toContain('data-testid="material-snapshot-note"');
    expect(markup).toContain("サムネイルは取り込み時点のスナップショット");
    expect(markup).toContain(`data-testid="material-label-${row.id}"`);
    expect(markup).toContain(`data-testid="material-preview-${row.id}"`);
    expect(markup).toContain('href="https://portfolio.example.com/"');
    // A URL row has no stored original — no download verb.
    expectNoStoredOriginalControls(markup, row);
  });

  it("a URL label links to the same original URL, and the name folds inside the link (D-327)", () => {
    const row = source({ url: "https://portfolio.example.com/a-very-long-path" });
    const markup = shelf([row]);
    const label = tagByTestId(markup, `material-label-${row.id}`);
    expect(label.name).toBe("a");
    expect(label.attributes).toContain('href="https://portfolio.example.com/a-very-long-path"');
    expect(label.attributes).toContain('target="_blank"');
    expect(label.attributes).toContain('rel="noopener noreferrer"');
    // The link is the box a finger gets (D-212), and the whole name is on the
    // card: it folds anywhere inside the link, with no cut and no hover face.
    const labelClasses = classesByTestId(markup, `material-label-${row.id}`);
    expect(labelClasses).toEqual(expect.arrayContaining([...STANDALONE_LINK_BOX, "wrap-anywhere"]));
    expect(labelClasses).not.toContain("truncate");
    expect(markup).toMatch(
      new RegExp(`data-testid="material-label-${row.id}"[^>]*>${row.label}</a>`),
    );
    expect(markup).not.toContain("truncate");
    expect(label.attributes).toContain("focus-visible:outline-2");
    expect(label.attributes).toContain("focus-visible:outline-wire");
    expect(label.attributes).not.toContain('tabindex="0"');
    const preview = tagByTestId(markup, `material-preview-${row.id}`);
    expect(preview.name).toBe("a");
    expect(preview.attributes).toContain('tabindex="-1"');
    // The preview contents are hidden from assistive technology, so the link needs its own
    // name.
    expect(preview.attributes).toContain(`aria-label="${row.label}"`);
    expect(preview.attributes).toContain('href="https://portfolio.example.com/a-very-long-path"');
    expect(markup).not.toContain(`material-open-${row.id}`);
    expect(markup).toContain(row.label);
  });

  it("a file card without a thumbnail falls back to the icon and offers open + download via the resource route", () => {
    const row = source({
      kind: "file_document",
      label: "Resume.pdf",
      url: null,
      hasFile: true,
    });
    const markup = shelf([row]);
    expect(markup).toContain('data-testid="material-icon"');
    expect(markup).not.toContain('data-testid="material-thumbnail"');
    // No snapshot note without a snapshot on screen.
    expect(markup).not.toContain('data-testid="material-snapshot-note"');
    expect(markup).toContain(`href="/profile/materials/${row.id}/file"`);
    expect(markup).toContain(`href="/profile/materials/${row.id}/file?download=1"`);
    const label = tagByTestId(markup, `material-label-${row.id}`);
    expect(label.name).toBe("a");
    expect(label.attributes).toContain(`href="/profile/materials/${row.id}/file"`);
    expect(label.attributes).not.toContain('tabindex="0"');
    const preview = tagByTestId(markup, `material-preview-${row.id}`);
    expect(preview.name).toBe("a");
    expect(preview.attributes).toContain('tabindex="-1"');
    expect(preview.attributes).toContain(`aria-label="${row.label}"`);
    expect(preview.attributes).toContain(`href="/profile/materials/${row.id}/file"`);
    expect(markup).not.toContain(`material-open-${row.id}`);
    expect(markup.match(new RegExp(`href="/profile/materials/${row.id}/file"`, "gu"))).toHaveLength(
      2,
    );
  });

  it("stored-original cards carry the import date and default-private disclosure chip", () => {
    const row = source({ kind: "file_document", url: null, hasFile: true });
    const markup = shelf([row]);
    expect(markup).toContain('data-testid="material-imported-at"');
    expect(markup).toContain("取り込み");
    expect(markup).toContain(`data-testid="material-disclosure-${row.id}"`);
    expect(markup).toContain("自動共有なし");
    // Default state carries no shared-count chip.
    expect(markup).not.toContain(`data-testid="material-shared-${row.id}"`);
  });

  it("a milestone policy renders its label chip and granted shares their count chip", () => {
    const row = source({
      kind: "file_document",
      url: null,
      hasFile: true,
      disclosure: {
        policy: "on_scheduling",
        shares: [
          { organizationId: "org-1", organizationName: "Company A", state: "granted" },
          { organizationId: "org-2", organizationName: "Company B", state: "withdrawn" },
        ],
      },
    });
    const markup = shelf([row]);
    expect(markup).toContain("日程調整開始時に自動共有");
    expect(markup).toContain(`data-testid="material-shared-${row.id}"`);
    // The withdrawn standing never counts as shared. Two parts that each stay
    // on one line with the one place to fold between them, before the count
    // (D-325); read as text, the sentence is whole.
    expect(sharedCount(markup, row.id)).toEqual({
      inner:
        '<span class="whitespace-nowrap">· 許可済み</span><wbr/><span class="whitespace-nowrap">1社</span>',
      text: "· 許可済み1社",
    });
    expectMaterialActions(markup, row);
  });

  it("distinguishes file download accessible names by document label", () => {
    const first = source({ kind: "file_document", label: "Resume.pdf", hasFile: true });
    const second = source({ kind: "file_document", label: "Portfolio.pdf", hasFile: true });
    const markup = shelf([first, second]);
    expect(markup).toContain('aria-label="ダウンロード: Resume.pdf"');
    expect(markup).toContain('aria-label="ダウンロード: Portfolio.pdf"');
  });

  it("orders each card as header → preview → meta → one action row", () => {
    const row = source({
      kind: "file_document",
      label: "Resume.pdf",
      url: null,
      hasFile: true,
      disclosure: {
        policy: "on_scheduling",
        shares: [{ organizationId: "org-1", organizationName: "Company A", state: "granted" }],
      },
    });
    const markup = shelf([row]);
    const zoneIndexes = ["header", "preview", "meta", "actions"].map((zone) =>
      markup.indexOf(`data-testid="material-${zone}-${row.id}"`),
    );
    expect(zoneIndexes.every((index) => index >= 0)).toBe(true);
    expect(zoneIndexes).toEqual([...zoneIndexes].sort((a, b) => a - b));
    const disclosureTriggerStart = markup.indexOf(
      `data-testid="material-disclosure-toggle-${row.id}"`,
    );
    const disclosureTriggerEnd = markup.indexOf("</button>", disclosureTriggerStart);
    expect(markup.indexOf(`data-testid="material-disclosure-${row.id}"`)).toBeGreaterThan(
      disclosureTriggerStart,
    );
    expect(markup.indexOf(`data-testid="material-shared-${row.id}"`)).toBeLessThan(
      disclosureTriggerEnd,
    );
  });

  it("SSR carries the disclosure controls trigger but NO write path — every disclosure verb is a scripted fetcher submit from the opened controls", () => {
    const row = source({
      kind: "file_document",
      url: null,
      disclosure: {
        policy: "on_match",
        shares: [{ organizationId: "org-1", organizationName: "Company A", state: "granted" }],
      },
    });
    const markup = shelf([row]);
    expect(markup).toContain(`data-testid="material-disclosure-toggle-${row.id}"`);
    // Zero write paths in the idle markup: the closed DisclosureContent is
    // force-mounted (display:none), so a standing form would surface here —
    // none of the three disclosure verbs exists as a form value anywhere.
    expect(markup).not.toContain("set-material-policy");
    expect(markup).not.toContain("grant-material-share");
    expect(markup).not.toContain("withdraw-material-share");
  });

  it("keeps URL rows outside disclosure and download while retaining header deletion", () => {
    const row = source({ url: "https://portfolio.example.com" });
    const markup = shelf([row]);
    expect(markup).toContain(`data-testid="material-header-${row.id}"`);
    expect(markup).toContain(`data-testid="import-row-remove-${row.id}"`);
    expect(markup).not.toContain(`material-disclosure-toggle-${row.id}`);
    expect(markup).not.toContain(`material-disclosure-block-${row.id}`);
    expect(markup).not.toContain(`material-download-${row.id}`);
    expect(markup).not.toContain(`material-actions-${row.id}`);
  });

  it("keeps open, disclosure, and download as independent boundaries across every material shape", () => {
    const url = source({ kind: "url", url: "https://portfolio.example.com", hasFile: false });
    const pasted = source({ kind: "pasted_text", label: "Pasted text", url: null });
    const stored = source({
      kind: "file_document",
      label: "Resume.pdf",
      url: null,
      hasFile: true,
    });
    const lapras = source({ kind: "lapras", label: "LAPRAS", url: null });
    const markup = shelf([url, pasted, stored, lapras]);

    expect(materialOpenHref(url)).toBe("https://portfolio.example.com");
    expect(materialOpenHref(pasted)).toBeNull();
    expect(materialOpenHref(stored)).toBe(`/profile/materials/${stored.id}/file`);
    expect(materialOpenHref(lapras)).toBeNull();

    expect(markup).not.toContain(`material-actions-${url.id}`);
    expect(markup).toContain(`material-actions-${pasted.id}`);
    expect(markup).not.toContain(`material-download-${pasted.id}`);
    expect(markup).toContain(`material-actions-${stored.id}`);
    expect(markup).toContain(`material-download-${stored.id}`);
    expect(markup).not.toContain(`material-actions-${lapras.id}`);
  });

  it("rows without a stored object (inline:/lapras) show icon + metadata only — no open, no download", () => {
    // A JSON Resume read in-request keeps nothing to hand over (D-264).
    const inline = source({
      kind: "file_json_resume",
      label: "resume.json",
      url: null,
      canShare: false,
    });
    const lapras = source({ kind: "lapras", label: "LAPRAS", url: null });
    const markup = shelf([inline, lapras]);
    expect(materialOpenHref(inline)).toBeNull();
    expect(materialOpenHref(lapras)).toBeNull();
    expect(markup).not.toContain("material-open-");
    expect(markup).not.toContain("material-download-");
    // LAPRAS keeps the generic file icon; the JSON row wears its own face.
    expect(markup).toContain('data-testid="material-icon"');
    expect(markup).toContain('data-testid="material-json-face"');
    for (const row of [inline, lapras]) {
      const label = tagByTestId(markup, `material-label-${row.id}`);
      expect(label.name).toBe("span");
      // Plain text with nothing to press: no Tab stop, and the name folds
      // anywhere inside its own column instead of being cut (D-327).
      expect(label.attributes).not.toContain("tabindex");
      expect(label.attributes).not.toContain("href=");
      const classes = classesByTestId(markup, `material-label-${row.id}`);
      expect(classes).toContain("wrap-anywhere");
      expect(classes).not.toContain("truncate");
    }
    expect(markup).not.toContain(`material-disclosure-${inline.id}`);
    expect(markup).not.toContain(`material-disclosure-${lapras.id}`);
    expect(markup).not.toContain("material-disclosure-block-");
    expect(markup).not.toContain("material-actions-");
  });

  it("a JSON Resume with a stored original carries the same disclosure block as a document, under its own face", () => {
    const stored = {
      label: "resume",
      url: null,
      hasFile: true,
      canShare: true,
      sectionCounts: [{ section: "work" as const, count: 1 }],
    };
    const json = source({ ...stored, kind: "file_json_resume" });
    const doc = source({ ...stored, kind: "file_document" });
    const markup = shelf([json]);
    expectMaterialActions(markup, json);
    for (const testId of [
      `material-disclosure-block-${json.id}`,
      `material-disclosure-${json.id}`,
      `material-policy-select-${json.id}`,
      `material-policy-apply-${json.id}`,
    ]) {
      expect(markup, testId).toContain(`data-testid="${testId}"`);
    }
    expect(markup).toContain("自動共有の設定");
    expect(markup).not.toContain(`material-shared-${json.id}`);
    expect(markup).toContain('data-testid="material-json-face"');
    expect(markup).toContain("職歴 1");
    // The block is drawn by one condition for every shareable kind: the
    // document twin's block is the same markup, id for id.
    const blockOf = (text: string, id: string) => {
      const start = text.indexOf(`data-testid="material-actions-${id}"`);
      const end = text.indexOf("</li>", start);
      if (start < 0 || end < 0) throw new Error("material block missing");
      return text.slice(start, end).replaceAll(id, "ID");
    };
    expect(blockOf(markup, json.id)).toBe(blockOf(shelf([doc]), doc.id));
  });

  it("a shared JSON Resume names its grantee count and offers withdraw per company", () => {
    const shared = source({
      kind: "file_json_resume",
      label: "resume.json",
      url: null,
      hasFile: true,
      disclosure: {
        policy: "on_match",
        shares: [
          { organizationId: "org-1", organizationName: "Aoba Instruments", state: "granted" },
        ],
      },
    });
    const markup = shelf([shared]);
    expect(sharedCount(markup, shared.id).text).toBe("· 許可済み1社");
    expect(markup).toContain(`data-testid="material-share-${shared.id}-org-1"`);
    expect(markup).toContain(`data-testid="material-share-withdraw-${shared.id}-org-1"`);
    expect(markup).toContain(`data-testid="material-policy-select-${shared.id}"`);
    expect(markup).toContain(`data-testid="material-download-${shared.id}"`);
  });

  it("an in-request JSON Resume with a share on record keeps only its chips and withdraw (D-264)", () => {
    const shared = source({
      kind: "file_json_resume",
      label: "resume.json",
      url: null,
      canShare: false,
      disclosure: {
        policy: "private",
        shares: [
          { organizationId: "org-1", organizationName: "Aoba Instruments", state: "granted" },
        ],
      },
    });
    const markup = shelf([shared]);
    expect(markup).toContain(`data-testid="material-disclosure-block-${shared.id}"`);
    expect(markup).toContain(`data-testid="material-shared-${shared.id}"`);
    expect(markup).toContain(`data-testid="material-share-withdraw-${shared.id}-org-1"`);
    expect(markup).not.toContain(`material-policy-select-${shared.id}`);
    expect(markup).not.toContain(`material-policy-apply-${shared.id}`);
    expect(markup).not.toContain(`material-download-${shared.id}`);
    expect(markup).not.toContain("自動共有の設定");
    expect(markup).toContain('data-testid="material-json-face"');
  });

  it("a row with nothing to hand over has no disclosure block, and its failed face is untouched", () => {
    const refused = source({
      kind: "file_document",
      label: "rirekisho-noext",
      url: null,
      status: "failed",
      error: "unsupported_format",
      draftCount: 0,
      canShare: false,
    });
    const kept = source({
      kind: "file_document",
      label: "hello.txt",
      url: null,
      status: "failed",
      error: "no_extractable_content",
      draftCount: 0,
      hasFile: true,
    });
    const markup = shelf([refused, kept]);
    expectNoStoredOriginalControls(markup, refused);
    expect(markup).not.toContain(`material-actions-${refused.id}`);
    expect(markup).toContain("この形式のファイルは読み込めません");
    // A failed row that kept its original is an ordinary material.
    expectMaterialActions(markup, kept);
    expect(markup).toContain(`data-testid="material-policy-select-${kept.id}"`);
  });

  it("a share already on record keeps the block — its chips and withdraw — without the policy choice", () => {
    const shared = source({
      kind: "file_document",
      label: "rirekisho-noext",
      url: null,
      status: "failed",
      error: "unsupported_format",
      draftCount: 0,
      canShare: false,
      disclosure: {
        policy: "private",
        shares: [
          { organizationId: "org-1", organizationName: "Aoba Instruments", state: "granted" },
        ],
      },
    });
    const markup = shelf([shared]);
    expect(markup).toContain(`data-testid="material-disclosure-block-${shared.id}"`);
    const chip = markup.match(
      new RegExp(`data-testid="material-disclosure-${shared.id}"[^>]*>([^<]*)<`, "u"),
    );
    expect(chip?.[1]).toBe("自動共有なし");
    expect(markup).toContain(`data-testid="material-shared-${shared.id}"`);
    expect(markup).toContain(`data-testid="material-share-${shared.id}-org-1"`);
    expect(markup).toContain(`data-testid="material-share-withdraw-${shared.id}-org-1"`);
    expect(markup).not.toContain(`material-policy-select-${shared.id}`);
    expect(markup).not.toContain(`material-policy-apply-${shared.id}`);
    expect(markup).not.toContain("自動共有の設定");
  });

  it("the trust boundary copy is standing shelf furniture, and failed retryable rows keep the re-run control", () => {
    const failed = source({ status: "failed", error: "fetch_failed", draftCount: 0 });
    const markup = shelf([failed]);
    expect(markup).toContain('data-testid="materials-trust-note"');
    expect(markup).toContain("資料はマッチングに使いません");
    expect(markup).toContain('data-testid="import-row-error"');
    expect(markup).toContain(`data-testid="import-row-retry-${failed.id}"`);
    expect(markup).toContain(`data-testid="import-row-remove-${failed.id}"`);
  });

  it("applies coarse-hit-target directly to Delete and Retry without changing colors (D-276)", () => {
    const failed = source({ status: "failed", error: "fetch_failed", draftCount: 0 });
    const markup = shelf([failed]);
    expect(classesByTestId(markup, `import-row-remove-${failed.id}`)).toEqual(
      expect.arrayContaining(["coarse-hit-target", "shrink-0", "text-fg-muted", "hover:underline"]),
    );
    expect(classesByTestId(markup, `import-row-retry-${failed.id}`)).toEqual(
      expect.arrayContaining([
        "coarse-hit-target",
        "shrink-0",
        "text-wire-text",
        "hover:underline",
      ]),
    );
  });

  it("the drawer's summary bar wears coarse-hit-target: its 44 comes from a floor, not from its line height", () => {
    expect(classesByTestId(shelf([]), "import-drawer-toggle")).toContain("coarse-hit-target");
  });

  it("a fetch_refused row explains the refusal and offers no retry control", () => {
    const refused = source({ status: "failed", error: "fetch_refused", draftCount: 0 });
    const markup = shelf([refused]);
    expect(markup).toContain("このサイトは自動取得を受け付けていません");
    // The next step points at the shelf's own paste lane (rendered above the rows).
    expect(markup).toContain("コピーして貼り付けでお試しください");
    // A re-run of the same URL never passes, so the promise-breaking button is gone.
    expect(markup).not.toContain("import-row-retry-");
    expect(markup).toContain(`data-testid="import-row-remove-${refused.id}"`);
  });

  it("renders the paste lane with the candidate-context placeholder", () => {
    const markup = shelf([]);
    expect(markup).toContain('data-testid="import-paste-input"');
    expect(markup).toContain('data-testid="import-paste-add"');
    // The candidate placeholder, not the employer copy the shared lane defaults to.
    expect(markup).toContain("職務経歴書や自己PRなど、手元の資料のテキストを貼り付けてください");
    expect(markup).not.toContain("求人票や打ち合わせメモ");
  });

  it("the candidate shelf never draws the organization's connector lanes or their staff-settings door", () => {
    const markup = shelf([source({})]);
    // The shared intake IS drawn — the absence below is not an empty render.
    expect(markup).toContain('data-testid="import-paste-input"');
    expect(markup).not.toContain('data-testid="import-connectors"');
    expect(markup).not.toContain("connector-settings-link-");
    expect(markup).not.toContain("/org?settings=");
  });

  it("a storage-less install keeps the whole shelf on icons + metadata, and its file seat names JSON Resume alone", () => {
    const row = source({
      kind: "file_json_resume",
      label: "resume.json",
      url: null,
      canShare: false,
    });
    const markup = shelf([row], false);
    const at = markup.indexOf('data-testid="import-dropzone"');
    const seat = markup.slice(markup.lastIndexOf("<label", at), markup.indexOf("</label>", at));
    expect(at).toBeGreaterThan(-1);
    expect(seat.replace(/<[^>]*>/g, "")).toBe("ファイルを追加JSON Resume（resume.json）");
    expect(seat).toContain('accept=".json,application/json"');
    expect(seat).not.toContain("disabled");
    expect(markup).not.toContain("ストレージ");
    expect(markup).toContain('data-testid="material-json-face"');
    // The seat still takes a file, so an empty shelf's collapsed row keeps naming files.
    const empty = shelf([], false);
    expect(empty).toContain("ファイル・URLをまとめて渡せます");
    expect(empty).not.toContain("URL・テキストをまとめて渡せます");
    expect(markup).not.toContain("material-download-");
    expect(markup).not.toContain("material-disclosure-block-");
  });

  it("a drafted JSON Resume card wears the braced-sheet face with nonzero section badges", () => {
    const row = source({
      kind: "file_json_resume",
      label: "resume.json",
      url: null,
      sectionCounts: [
        { section: "work", count: 3 },
        { section: "education", count: 1 },
        { section: "skills", count: 12 },
      ],
    });
    const markup = shelf([row]);
    expect(markup).toContain('data-testid="material-json-face"');
    expect(markup).toContain("職歴 3");
    expect(markup).toContain("学歴 1");
    expect(markup).toContain("スキル 12");
    // With badges present the kind caption stands down.
    expect(markup).not.toContain(">JSON Resume<");
  });

  it("collapses sections beyond the first three into one badge showing the remaining count", () => {
    const row = source({
      kind: "file_json_resume",
      label: "resume.json",
      url: null,
      sectionCounts: [
        { section: "work", count: 2 },
        { section: "education", count: 1 },
        { section: "skills", count: 5 },
        { section: "certificates", count: 1 },
        { section: "awards", count: 1 },
      ],
    });
    const markup = shelf([row]);
    expect(markup).toContain("職歴 2");
    expect(markup).toContain("学歴 1");
    expect(markup).toContain("スキル 5");
    expect(markup).not.toContain("資格 1");
    expect(markup).not.toContain("受賞歴 1");
    expect(markup).toContain("他2");
  });

  it("a JSON Resume card without badge counts shows the icon and kind caption only", () => {
    const markup = shelf([source({ kind: "file_json_resume", label: "resume.json", url: null })]);
    expect(markup).toContain('data-testid="material-json-face"');
    expect(markup).toContain(">JSON Resume<");
    // Other kinds never wear the JSON face.
    const urlMarkup = shelf([source({})]);
    expect(urlMarkup).not.toContain("material-json-face");
  });
});

it.each(["en", "ja", "zh-Hans", "zh-Hant"] as const)(
  "%s: the shelf tag's count sentence splits before its count, and the count keeps its unit (D-325)",
  (locale) => {
    const i18n = localeTestInstance(locale);
    for (const shared of [1, 2, 9, 10, 11, 100, 1000]) {
      const sentence = `· ${i18n.t("profile:materials.sharedChip", { shared })}`;
      const parts = splitBeforeCount(sentence);
      expect(parts).toHaveLength(2);
      expect(parts.join("")).toBe(sentence);
      const digit = sentence.search(/\d/u);
      expect(digit).toBeGreaterThan(0);
      expect(parts[1]).toBe(sentence.slice(digit));
      expect(parts[0]).not.toMatch(/\d/u);
    }
  },
);

it("a sentence without a digit, and one that starts with its count, stay one part", () => {
  expect(splitBeforeCount("· 共有先なし")).toEqual(["· 共有先なし"]);
  expect(splitBeforeCount("11 companies")).toEqual(["11 companies"]);
  expect(splitBeforeCount("")).toEqual([""]);
});
