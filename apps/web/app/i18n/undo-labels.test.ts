import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
type Locale = (typeof LOCALES)[number];

const UNDO_LABELS: Record<Locale, string> = {
  en: "Undo",
  ja: "取り消す",
  "zh-Hans": "撤销",
  "zh-Hant": "復原",
};

const DECIDED_RECORD_LABELS = {
  "decisions.log.slotUndo": {
    en: "Change to unavailable",
    ja: "都合が悪いに変える",
    "zh-Hans": "改为时间不方便",
    "zh-Hant": "改為時間不方便",
  },
  "decisions.log.slotRechoose": {
    en: "Pick this slot after all",
    ja: "この枠に選び直す",
    "zh-Hans": "改为选择此时间段",
    "zh-Hant": "改為選擇此時段",
  },
  "decisions.log.interviewCancel": {
    en: "Cancel the interview",
    ja: "面談を取り消す",
    "zh-Hans": "取消面试",
    "zh-Hant": "取消面試",
  },
  "staffDecisions.log.scheduleUndo": {
    en: "Cancel confirmed schedule",
    ja: "日程確定を取り消す",
    "zh-Hans": "取消已确认日程",
    "zh-Hant": "取消已確認日程",
  },
} as const;

const CONSUMERS = {
  "components/decision-card.tsx": 1,
  "components/match-note-box.tsx": 1,
  "components/employer-decision-card.tsx": 1,
  "lib/search-job-toast.ts": 2,
  "routes/pool-detail.tsx": 1,
  "routes/company.tsx": 1,
  "components/profile-entry-form.tsx": 1,
  "components/private-conditions-settings.tsx": 1,
  "components/rewrite-parts.tsx": 1,
  "components/ui/star-mark.tsx": 1,
  "components/job-conditions-settings.tsx": 1,
  "routes/pipeline-candidacy.tsx": 1,
  "components/aspect-list-editor.tsx": 1,
  // The “Created ‘{title}’ as a draft.” toast (ADR-0138, row
  // "duplicate into a draft"): the undo deletes the never-published draft.
  "routes/job-brief.tsx": 1,
} as const;

// Anchored on the catalog key, which every spelling has to carry: the
// `common:`-prefixed call and a call through a `t` bound to the common
// namespace both match; a test's expectation string (`t:common:…`) does not.
const UNDO_CALL = /\("(?:common:)?action\.undo"/g;

function walkSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walkSources(path);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

// Read during collection so filesystem latency stays outside each test's timeout.
const APP_SOURCE_TEXT = new Map(
  walkSources(APP_DIR).map((path) => [path, readFileSync(path, "utf8")] as const),
);

function undoCallCount(source: string): number {
  return source.match(UNDO_CALL)?.length ?? 0;
}

function catalog(locale: Locale, namespace: string): unknown {
  return JSON.parse(readFileSync(join(APP_DIR, "locales", locale, `${namespace}.json`), "utf8"));
}

function valueAt(root: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, segment) => {
    if (value === null || typeof value !== "object") return undefined;
    return (value as Record<string, unknown>)[segment];
  }, root);
}

function catalogValue(locale: Locale, qualifiedPath: string): unknown {
  const [namespace, ...segments] = qualifiedPath.split(".");
  if (namespace === undefined) return undefined;
  return valueAt(catalog(locale, namespace), segments.join("."));
}

describe("undo label vocabulary", () => {
  it.each(LOCALES)("%s: immediate undo has one common label", (locale) => {
    expect(catalogValue(locale, "common.action.undo")).toBe(UNDO_LABELS[locale]);
  });

  it.each(LOCALES)(
    "%s: durable decided-record actions name their compensating result",
    (locale) => {
      for (const [key, labels] of Object.entries(DECIDED_RECORD_LABELS)) {
        expect(catalogValue(locale, key), key).toBe(labels[locale]);
      }
    },
  );

  it("the registry is the walk: every consumer under app/ is registered with its count", () => {
    // The registry records which files are approved immediate-undo toasts; the
    // walk measures whether the registry is complete. A consumer the walk finds
    // that the registry lacks (or a stale row) fails here, never silently.
    const measured: Record<string, number> = {};
    for (const [path, source] of APP_SOURCE_TEXT) {
      const count = undoCallCount(source);
      if (count > 0) measured[relative(APP_DIR, path)] = count;
    }
    expect(measured).toEqual({ ...CONSUMERS });
  });
});
