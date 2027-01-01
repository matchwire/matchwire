import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { REPLY_ASSIST_NOTICE, SUPPORTED_LOCALES } from "@matchwire/schema";
import { expect, it } from "vitest";

// A consent names one notice (ADR-0281). The screens draw it from the
// catalog and the MCP tools return it from `@matchwire/schema`, so the two
// must be the same sentences in every language.
it.each(SUPPORTED_LOCALES)("draws in %s the notice that the MCP tools return", (locale) => {
  const catalog = JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../locales/${locale}/connections.json`, import.meta.url)),
      "utf8",
    ),
  ) as { replyAssist: Record<string, string> };
  const { what, why, result } = catalog.replyAssist;
  expect({ what, why, result }).toEqual(REPLY_ASSIST_NOTICE[locale]);
});
