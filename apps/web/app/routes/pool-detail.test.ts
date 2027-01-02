import { randomUUID } from "node:crypto";
import { EVALUATION_REQUEST_ITEMS_MAX } from "@matchwire/schema";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pendingEvaluatorLabel } from "../components/evaluation-request-labels";
import { UNDO_TOAST_MS } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import {
  poolSelection,
  shouldRevalidate,
  removedToastOptions,
  undoRemoveMemberFields,
} from "./pool-detail";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(join(HERE, path), "utf8");

const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"] as const;

const localeCandidates = (locale: (typeof LOCALES)[number]) =>
  JSON.parse(read(`../locales/${locale}/candidates.json`)) as Record<
    string,
    Record<string, string>
  >;

describe("quick grades derive from the single EVALUATION_GRADES definition", () => {
  const route = read("./pool-detail.tsx");

  it("both the button row and the action gate read EVALUATION_GRADES", () => {
    expect(route).toContain("EVALUATION_GRADES.find(");
    expect(route).toContain("{EVALUATION_GRADES.map(");
  });

  it("no hard-coded grade chain remains", () => {
    expect(route).not.toMatch(/grade\s*!==\s*"S"/);
    // The per-letter catalog keys (gradeS/gradeA/gradeB) are retired for the
    // one parameterized gradeAs key ("gradeAs" itself must not trip this).
    expect(route).not.toMatch(/grade[SAB]\b/);
  });
});

describe("D3 discipline: no delegate-reads/prioritizes promise (grep-fixed)", () => {
  // The forbidden promise shapes, per locale script.
  const FORBIDDEN = [
    /代理人AIが読/,
    /代理人AIが優先/,
    /エージェントが読/,
    /エージェントが優先/,
    /agent (will )?(read|prioriti)/i,
    /AI代理人会(读|閱讀|优先|優先)/,
  ];

  it("the route source carries no promise copy", () => {
    const route = read("./pool-detail.tsx");
    for (const pattern of FORBIDDEN) {
      expect(route).not.toMatch(pattern);
    }
  });

  it.each([...LOCALES])("the %s poolDetail/pools catalogs carry no promise copy", (locale) => {
    const catalog = localeCandidates(locale);
    const copy = JSON.stringify([catalog.poolDetail, catalog.pools]);
    for (const pattern of FORBIDDEN) {
      expect(copy).not.toMatch(pattern);
    }
  });
});

describe("undo toast for removal (mock scenario Q)", () => {
  const t = jaTestInstance().t;
  const removed = { personId: "p-1", name: "Smith" };

  it("builds a timed success toast with the shared undo action in removedToastOptions", () => {
    let undone = false;
    const options = removedToastOptions(t, removed, () => {
      undone = true;
    });
    expect(options.title).toBe("Smithさんを外しました");
    expect(options.variant).toBe("success");
    expect(options.durationMs).toBe(UNDO_TOAST_MS);
    expect(options.action?.label).toBe("取り消す");
    options.action?.onClick();
    expect(undone).toBe(true);
  });

  it("copies only member identity into the undo intent in undoRemoveMemberFields", () => {
    expect(undoRemoveMemberFields(removed)).toEqual({
      _action: "undo-remove-member",
      personId: "p-1",
    });
  });

  it("submits removal via fetcher with the name needed for undo", () => {
    const route = read("./pool-detail.tsx");
    // The remove hand rides the fetcher (no full-page redirect) and the
    // hidden fields round-trip the toast/restore payload.
    expect(route).toContain("<removeFetcher.Form");
    expect(route).toContain('name="name" value={member.card.name}');
    // The remove branch answers the fetcher instead of redirecting.
    expect(route).toContain("removed: {");
  });

  it("shows removal and undo failures in an error toast without an unhandled 500", () => {
    const route = read("./pool-detail.tsx");
    expect(route).toContain('toast({ title: result.error, variant: "error" });');
    expect(route).toContain('toast({ title: undoFetcher.data.error, variant: "error" });');
  });
});

describe("pending request chip (mock scenario Q)", () => {
  const t = jaTestInstance().t;

  it("resolves pendingEvaluatorLabel to the member name with an honorific or list.unknownMember (AC6)", () => {
    const members = [{ personId: "p-1", name: "Smith" }];
    expect(pendingEvaluatorLabel(t, members, "p-1")).toBe("Smithさん");
    expect(pendingEvaluatorLabel(t, members, "p-gone")).toBe("（元メンバー）");
  });

  it("links the row chip to tab=sent and renders the evaluator and date via pending.chip (AC4)", () => {
    const route = read("./pool-detail.tsx");
    expect(route).toContain("member-pending-request-");
    expect(route).toContain('"/evaluation-requests?tab=sent"');
    expect(route).toContain("evaluationRequests:pending.chip");
    expect(route).toContain("pendingEvaluatorLabel");
    // The date rides the SAME device-timezone short format as addedAt.
    expect(route.match(/formatZonedShortDate/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });
});

describe("pool selection across pages", () => {
  it("counts unique valid IDs up to the evaluation request limit, including the 51st", () => {
    const ids = Array.from({ length: EVALUATION_REQUEST_ITEMS_MAX }, () => randomUUID());
    const first = ids[0] as string;
    expect(poolSelection(["bad", first.toUpperCase(), first, ...ids, randomUUID()])).toEqual(ids);
  });

  it("reloads the list on a page turn but not when checking a box", () => {
    const currentUrl = new URL("http://localhost/pools/p?page=2");
    const selected = randomUUID();
    for (const page of [1, 2]) {
      const nextUrl = new URL(`?page=${page}&selected=${selected}`, currentUrl);
      expect(
        shouldRevalidate({ currentUrl, nextUrl, defaultShouldRevalidate: true } as Parameters<
          typeof shouldRevalidate
        >[0]),
      ).toBe(page !== 2);
    }
  });
});

describe("the pool's standalone links wear STANDALONE_LINK_CLASSES (D-212)", () => {
  const route = read("./pool-detail.tsx");

  it("the route imports the shared constant and spells no link class of its own", () => {
    expect(route).toMatch(
      /import \{[^}]*\bSTANDALONE_LINK_CLASSES\b[^}]*\} from "\.\.\/components\/ui\/cn"/,
    );
    expect(route).toContain("const LINK_CLASSES = STANDALONE_LINK_CLASSES;");
    expect(route).not.toContain('"inline-link rounded-input"');
    expect(route).not.toContain('"inline-link"');
  });

  it("the filter, door and pending-request links all read LINK_CLASSES, the pending one without its own inline-flex", () => {
    for (const testid of ["filter-", "member-door-", "member-pending-request-"]) {
      // The filter prefix also hits the selected Chip and the `filter-count-*` span;
      // only the <Link> tags count.
      const tags: string[] = [];
      let at = route.indexOf(`data-testid={\`${testid}`);
      while (at > -1) {
        const open = route.lastIndexOf("<", at);
        if (route.startsWith("<Link", open))
          tags.push(route.slice(open, route.indexOf(">", at) + 1));
        at = route.indexOf(`data-testid={\`${testid}`, at + 1);
      }
      expect(tags.length, testid).toBeGreaterThan(0);
      for (const tag of tags) {
        expect(tag, testid).toMatch(/className=\{(cn\()?LINK_CLASSES\b/);
        expect(tag, testid).not.toContain('"inline-flex"');
      }
    }
  });

  it("the filter link wraps its word-and-count label in one inline child, so the flex box keeps the space (VRT pool-detail)", () => {
    const at = route.indexOf(
      "<Link\n                key={entry.value}\n                to={filterHref(entry.value)}",
    );
    expect(at).toBeGreaterThan(-1);
    const block = route.slice(at, route.indexOf("</Link>", at));
    expect(block).toContain("<span>{label}</span>");
    expect(block).not.toMatch(/>\s*\{label\}\s*$/);
  });
});
