import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DocsLocale } from "./i18n.ts";
import type { McpToolSurface } from "./mcp-page-model.ts";
import { translateTools } from "./mcp-translations.ts";
import ja from "./translations/mcp-ja.json" with { type: "json" };
import hans from "./translations/mcp-zh-Hans.json" with { type: "json" };
import hant from "./translations/mcp-zh-Hant.json" with { type: "json" };

// Validate all languages together, before the build enumerates any routes.
const { tools }: { tools: McpToolSurface[] } = JSON.parse(
  readFileSync(join(process.cwd(), "mcp-tools.json"), "utf8"),
);
export const mcpTools = {
  en: tools,
  ja: translateTools("ja", tools, ja),
  "zh-Hans": translateTools("zh-Hans", tools, hans),
  "zh-Hant": translateTools("zh-Hant", tools, hant),
} satisfies Record<DocsLocale, McpToolSurface[]>;

export function toolAt(locale: DocsLocale, slugs: readonly string[]) {
  if (slugs.length !== 2 || slugs[0] !== "mcp") return undefined;
  return mcpTools[locale].find((tool) => tool.name === slugs[1]);
}
