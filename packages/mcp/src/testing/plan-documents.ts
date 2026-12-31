import { readdirSync } from "node:fs";
import { join } from "node:path";

function markdown(directory: string, recursive: boolean): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (recursive && entry.isDirectory()) return markdown(path, true);
    return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
  });
}

export function prdDocuments(root: string): string[] {
  return markdown(join(root, "prd"), true);
}

export function planningDocuments(root: string): string[] {
  return [...prdDocuments(root), ...markdown(join(root, "specs"), false)];
}
