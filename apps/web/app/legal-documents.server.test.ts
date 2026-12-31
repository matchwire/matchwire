import { describe, expect, test } from "vitest";
import {
  configuredLegalDocuments,
  configuredLegalRevisionNotice,
  legalRevisionMode,
} from "./legal-documents.server";

const FULL_ENV = {
  MW_LEGAL_TERMS_URL: "https://legal.example/terms",
  MW_LEGAL_TERMS_VERSION: "2026-09-01",
  MW_LEGAL_PRIVACY_URL: "https://legal.example/privacy",
  MW_LEGAL_PRIVACY_VERSION: "2026-09-01",
};

describe("configuredLegalDocuments", () => {
  test("both pairs set → both documents, terms first, url+version verbatim (AC5)", () => {
    expect(configuredLegalDocuments(FULL_ENV)).toEqual([
      { kind: "terms", url: "https://legal.example/terms", version: "2026-09-01" },
      { kind: "privacy", url: "https://legal.example/privacy", version: "2026-09-01" },
    ]);
  });

  test("an operator's own URL is returned as configured, no managed-deployment branch", () => {
    const docs = configuredLegalDocuments({
      MW_LEGAL_TERMS_URL: "https://selfhost.example.co.jp/kiyaku",
      MW_LEGAL_TERMS_VERSION: "v3",
    });
    expect(docs).toEqual([
      { kind: "terms", url: "https://selfhost.example.co.jp/kiyaku", version: "v3" },
    ]);
  });

  test("nothing set (the self-host default) → empty — the consent step does not exist", () => {
    expect(configuredLegalDocuments({})).toEqual([]);
  });

  test.each([undefined, "", "   ", ":not-a-url", "javascript:alert(1)", "ftp://x.example/legal"])(
    "an unset, empty, malformed, or non-http URL drops that document (%s)",
    (url) => {
      expect(
        configuredLegalDocuments({
          ...FULL_ENV,
          ...(url === undefined ? { MW_LEGAL_TERMS_URL: undefined } : { MW_LEGAL_TERMS_URL: url }),
        }),
      ).toEqual([{ kind: "privacy", url: "https://legal.example/privacy", version: "2026-09-01" }]);
    },
  );

  test.each([undefined, "", "   "])(
    "a half-set pair (missing/empty version) drops that document (%s)",
    (version) => {
      expect(
        configuredLegalDocuments({
          ...FULL_ENV,
          ...(version === undefined
            ? { MW_LEGAL_PRIVACY_VERSION: undefined }
            : { MW_LEGAL_PRIVACY_VERSION: version }),
        }),
      ).toEqual([{ kind: "terms", url: "https://legal.example/terms", version: "2026-09-01" }]);
    },
  );
});

describe("configuredLegalRevisionNotice", () => {
  test("bare document env → documents only, no flags, no dates, no summary", () => {
    expect(configuredLegalRevisionNotice(FULL_ENV)).toEqual({
      documents: configuredLegalDocuments(FULL_ENV),
      reconsentKinds: new Set(),
      effectiveDates: {},
      summary: null,
    });
  });

  test('reconsent is a strict "true" comparison — every other value means notice', () => {
    for (const value of ["TRUE", "1", "yes", " true", ""]) {
      expect(
        configuredLegalRevisionNotice({ ...FULL_ENV, MW_LEGAL_TERMS_RECONSENT: value })
          .reconsentKinds,
      ).toEqual(new Set());
    }
    expect(
      configuredLegalRevisionNotice({ ...FULL_ENV, MW_LEGAL_PRIVACY_RECONSENT: "true" })
        .reconsentKinds,
    ).toEqual(new Set(["privacy"]));
  });

  test("effective dates and the summary pass through verbatim; blank values drop", () => {
    const notice = configuredLegalRevisionNotice({
      ...FULL_ENV,
      MW_LEGAL_TERMS_EFFECTIVE_DATE: "2026-10-01",
      MW_LEGAL_PRIVACY_EFFECTIVE_DATE: "   ",
      MW_LEGAL_REVISION_SUMMARY: "We revised Article 17.",
    });
    expect(notice.effectiveDates).toEqual({ terms: "2026-10-01" });
    expect(notice.summary).toBe("We revised Article 17.");
    expect(
      configuredLegalRevisionNotice({ ...FULL_ENV, MW_LEGAL_REVISION_SUMMARY: " " }).summary,
    ).toBeNull();
  });

  test("revision env for an unconfigured document is dead weight (fail-dark like the pair)", () => {
    const notice = configuredLegalRevisionNotice({
      MW_LEGAL_TERMS_URL: "https://legal.example/terms",
      MW_LEGAL_TERMS_VERSION: "v1",
      // Privacy pair absent — its flags must not resurrect the document.
      MW_LEGAL_PRIVACY_RECONSENT: "true",
      MW_LEGAL_PRIVACY_EFFECTIVE_DATE: "2026-10-01",
    });
    expect(notice.documents.map((d) => d.kind)).toEqual(["terms"]);
    expect(notice.reconsentKinds).toEqual(new Set());
    expect(notice.effectiveDates).toEqual({});
  });

  test("hides the view whenever no documents are configured", () => {
    expect(configuredLegalRevisionNotice({ MW_LEGAL_REVISION_SUMMARY: "x" }).documents).toEqual([]);
  });
});

describe("legalRevisionMode", () => {
  const stale = [{ kind: "terms" as const }, { kind: "privacy" as const }];

  test("a stale document with NO record at all → consent (first consent; IdP-provisioned accounts land here)", () => {
    expect(legalRevisionMode(stale, new Set(["terms"]), new Set())).toBe("consent");
    expect(legalRevisionMode(stale, new Set(), new Set())).toBe("consent");
  });

  test("a reconsent-flagged stale document → consent even with an older record", () => {
    expect(legalRevisionMode(stale, new Set(["terms", "privacy"]), new Set(["privacy"]))).toBe(
      "consent",
    );
  });

  test("older records exist and no flag → notice (acknowledgement only)", () => {
    expect(legalRevisionMode(stale, new Set(["terms", "privacy"]), new Set())).toBe("notice");
  });

  test("a mixed set is governed by the strict side, and a flag on a NON-stale kind changes nothing", () => {
    // Only terms is stale; privacy carries the flag but is not in the set.
    expect(
      legalRevisionMode(
        [{ kind: "terms" as const }],
        new Set(["terms", "privacy"]),
        new Set(["privacy"]),
      ),
    ).toBe("notice");
  });
});
