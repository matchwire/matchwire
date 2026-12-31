import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * One place chooses the sentence for a send that never reached the server's
 * verdict (design README §8, D-248): `sendFailedText` in
 * `lib/transport-failure.ts` reads the answer and says either the cut-off
 * sentence or the size-refusal one. A seat that reads the cut-off sentence's
 * key itself would say "check your connection" to a person whose send was
 * refused for its size — so this walk reads every non-test source under
 * `app/` and fails on any other reader of that key.
 *
 * The walk is a standing `readdirSync`, not a grep: a seat born tomorrow is
 * in it. What it pins is the key's own spelling, which i18next compels —
 * `error.sendFailed` with or without its `common:` namespace, and the same
 * leaf under any other namespace (`thread.sendFailed` was one). The cases at
 * the bottom plant each spelling and watch it fire.
 *
 * The Banner has the same question one step earlier — whose answer it speaks
 * for — so the walk also holds every Banner drawn without `failed` to a file
 * that reads `useSendFailed`.
 */

const appDir = dirname(fileURLToPath(import.meta.url));

/** The one module allowed to read the key. */
const CHOOSER = "lib/transport-failure.ts";

/** A quoted translation key whose leaf is the cut-off sentence. */
const KEY = /["'`](?:[A-Za-z][\w-]*:)?(?:[\w-]+\.)*sendFailed["'`]/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "locales" ? [] : sources(path);
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return [];
    return [path];
  });
}

function directReaders(text: string): string[] {
  return text.match(KEY) ?? [];
}

describe("the cut-off sentence's key is read only by the one chooser", () => {
  const files = sources(appDir).map((path) => relative(appDir, path).split("\\").join("/"));

  it("the walk reaches the chooser and the seats around it", () => {
    expect(files).toContain(CHOOSER);
    expect(files).toContain("components/ui/send-failed-banner.tsx");
    expect(files).toContain("routes/conversation.tsx");
    expect(files.length).toBeGreaterThan(300);
  });

  it("the chooser reads the key, exactly once", () => {
    expect(directReaders(readFileSync(join(appDir, CHOOSER), "utf8"))).toEqual([
      '"common:error.sendFailed"',
    ]);
  });

  it("no other source reads it", () => {
    const offenders = files
      .filter((file) => file !== CHOOSER)
      .flatMap((file) =>
        directReaders(readFileSync(join(appDir, file), "utf8")).map((hit) => `${file}: ${hit}`),
      );
    expect(offenders).toEqual([]);
  });

  it("a Banner drawn without its answer speaks for the page's last cut-off send, so its file reads `useSendFailed`", () => {
    // A seat that draws from its own answer passes it (`failed=`); one that
    // passes none is the page's Banner, which only `useSendFailed` may raise.
    const unanswered = (text: string) =>
      (text.match(/<SendFailedBanner\b[\s\S]*?\/>/g) ?? []).filter((tag) => !/\bfailed=/.test(tag));
    const offenders = files.filter((file) => {
      const text = readFileSync(join(appDir, file), "utf8");
      return unanswered(text).length > 0 && !text.includes("useSendFailed(");
    });
    expect(offenders).toEqual([]);
    expect(unanswered("{failed ? <SendFailedBanner /> : null}")).toHaveLength(1);
    expect(unanswered('<SendFailedBanner\n  className="mt-2"\n/>')).toHaveLength(1);
    expect(unanswered("<SendFailedBanner failed={fetcher.data} />")).toEqual([]);
  });

  it("planted readers fire in every spelling; the hook's and the Banner's names do not", () => {
    expect(
      directReaders('toast({ title: t("common:error.sendFailed"), variant: "error" });'),
    ).toHaveLength(1);
    expect(directReaders('<span>{t("error.sendFailed")}</span>')).toHaveLength(1);
    expect(directReaders("t('thread.sendFailed')")).toHaveLength(1);
    expect(directReaders("t(`messages:thread.sendFailed`)")).toHaveLength(1);
    expect(directReaders('t("sendFailed", { ns: "common" })')).toHaveLength(1);
    expect(directReaders("const sendFailed = useSendFailed(actionData);")).toEqual([]);
    expect(directReaders("{sendFailed !== null ? <SendFailedBanner /> : null}")).toEqual([]);
    expect(directReaders('data-testid="send-failed"')).toEqual([]);
  });
});
