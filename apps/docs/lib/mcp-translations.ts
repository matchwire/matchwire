import { createHash } from "node:crypto";
import { z } from "zod";
import type { DocsLocale } from "./i18n.ts";
import type { McpToolSurface } from "./mcp-page-model.ts";

const text = z.string().trim().min(1);
const translation = z.strictObject({ title: text, description: text, source: text });

export function sourceDigest({ title, description }: McpToolSurface) {
  return createHash("sha256")
    .update(JSON.stringify([title, description]))
    .digest("hex");
}

// Join only the two human-readable fields. Never project the digest into the
// body or let a catalog replace a schema, identifier or annotation.
export function translateTools(
  locale: Exclude<DocsLocale, "en">,
  tools: readonly McpToolSurface[],
  catalog: Record<string, unknown>,
): McpToolSurface[] {
  const extra = new Set(Object.keys(catalog));
  const translated = tools.map((tool) => {
    const key = `${locale}/${tool.name}`;
    if (!extra.delete(tool.name)) throw new Error(`Missing MCP translation: ${key}`);
    const entry = translation.safeParse(catalog[tool.name]);
    if (!entry.success) throw new Error(`Invalid MCP translation: ${key} ${entry.error.message}`);
    const { title, description, source } = entry.data;
    const expected = sourceDigest(tool);
    if (source !== expected) throw new Error(`Stale MCP translation: ${key}, expected ${expected}`);
    if (title === tool.title?.trim() || description === tool.description?.trim())
      throw new Error(`Untranslated MCP text: ${key}`);
    return { ...tool, title, description };
  });
  for (const name of extra) throw new Error(`Extra MCP translation: ${locale}/${name}`);
  return translated;
}
