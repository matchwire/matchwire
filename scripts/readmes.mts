// README structure and change-impact instrument (ADR-0222).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";
import { type DefaultTreeAdapterMap, parseFragment } from "parse5";

type Node = DefaultTreeAdapterMap["node"];
export type Readme = { path: string; references: string[] };
export type Audit = { readmes: Readme[]; errors: string[] };
export type Impact = { readme: string; changed: boolean; sources: string[] };

const GUIDES = [
  "README.md",
  "apps/README.md",
  "packages/README.md",
  "docs/README.md",
  "docs/development/README.md",
  "docker/README.md",
];

function within(path: string, parent: string): boolean {
  return path === parent || path.startsWith(`${parent}/`);
}

function posix(path: string): string {
  return path.split(sep).join("/");
}

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node);
  if ("childNodes" in node) for (const child of node.childNodes) walk(child, visit);
}

/** Workspace discovery is pnpm's job, nested and excluded workspace paths included. */
export function workspaceDirs(root: string): string[] {
  const output: unknown = JSON.parse(
    execFileSync("pnpm", ["list", "--recursive", "--depth", "-1", "--json"], {
      cwd: root,
      encoding: "utf8",
    }),
  );
  return parseWorkspaceDirs(root, output);
}

export function parseWorkspaceDirs(root: string, output: unknown): string[] {
  if (!Array.isArray(output) || output.length === 0) throw new Error("pnpm returned no workspaces");
  const dirs = output.map((entry: unknown) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("path" in entry) ||
      typeof entry.path !== "string"
    ) {
      throw new Error("pnpm workspace entry has no path");
    }
    const path = relative(realpathSync(root), realpathSync(entry.path));
    const isOutsideRepository = isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`);
    if (isOutsideRepository) throw new Error("workspace is outside the repository");
    return posix(path);
  });
  return [...new Set(dirs.filter(Boolean))].sort();
}

/** Checks README presence, a heading, and local href/src targets; no network. */
export function auditReadmes(root: string, workspaces: string[]): Audit {
  const paths = [...new Set([...GUIDES, ...workspaces.map((dir) => `${dir}/README.md`)])].sort();
  const result: Audit = { readmes: [], errors: [] };
  for (const path of paths) {
    const absolute = resolve(root, path);
    const references = new Set<string>();
    result.readmes.push({ path, references: [] });
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      result.errors.push(`${path}: missing README`);
      continue;
    }
    const html = micromark(readFileSync(absolute, "utf8"), {
      allowDangerousHtml: true,
      extensions: [gfm()],
      htmlExtensions: [gfmHtml()],
    });
    let heading = false;
    walk(parseFragment(html), (node) => {
      if (!("tagName" in node)) return;
      if (node.tagName === "h1") heading = true;
      for (const attr of node.attrs) {
        const isDocumentedExclusion =
          !(
            (node.tagName === "a" && attr.name === "href") ||
            (node.tagName === "img" && attr.name === "src")
          ) ||
          attr.value.startsWith("#") ||
          attr.value.startsWith("/");
        if (isDocumentedExclusion) continue;
        const url = new URL(attr.value, pathToFileURL(absolute));
        if (url.protocol !== "file:") continue;
        const target = fileURLToPath(url);
        const local = posix(relative(root, target));
        const isLeavingRepository = isAbsolute(local) || local === ".." || local.startsWith("../");
        if (isLeavingRepository) {
          result.errors.push(`${path}: reference leaves repository: ${attr.value}`);
        } else {
          references.add(local);
          if (!existsSync(target)) result.errors.push(`${path}: missing target: ${attr.value}`);
        }
      }
    });
    if (!heading) result.errors.push(`${path}: missing level-one heading`);
    const entry = result.readmes.at(-1);
    if (entry) entry.references = [...references].sort();
  }
  return result;
}

/** No rename heuristic: both old and new paths matter to README owners. */
export function changedPaths(root: string, base: string): string[] {
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const ancestor = git(["merge-base", "HEAD", base]).trim();
  const tracked = git(["diff", "--name-only", "--no-renames", "-z", ancestor, "--"]);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]);
  return [...new Set(`${tracked}${untracked}`.split("\0").filter(Boolean))].sort();
}

/** Reading candidates, never an assertion that prose must change. */
export function readmeImpact(readmes: Readme[], workspaces: string[], changed: string[]): Impact[] {
  const candidates = new Map<string, Set<string>>();
  const add = (readme: string, source: string) => {
    if (!candidates.has(readme)) candidates.set(readme, new Set());
    candidates.get(readme)?.add(source);
  };
  for (const source of changed) {
    // Root promises and navigation can change even when no package README does.
    for (const guide of ["README.md", "docs/README.md"]) add(guide, source);
    for (const group of ["apps", "packages"])
      if (within(source, group)) add(`${group}/README.md`, source);
    for (const owner of workspaces)
      if (within(source, owner)) {
        add(`${owner}/README.md`, source);
      }
    if (
      [
        "scripts",
        "docker",
        ".github",
        "package.json",
        "pnpm-workspace.yaml",
        "pnpm-lock.yaml",
        "mise.toml",
        "justfile",
        "compose.yaml",
        ".env.example",
      ].some((path) => within(source, path))
    ) {
      add("docs/development/README.md", source);
      add("docker/README.md", source);
    }
    for (const readme of readmes) {
      if (readme.path === source || readme.references.some((target) => within(source, target)))
        add(readme.path, source);
    }
  }
  // Follow index links, not package navigation back-links: those would make
  // every sibling package an owner for every change.
  for (const readme of readmes)
    if (GUIDES.includes(readme.path))
      for (const target of readme.references)
        if ([...candidates.keys()].some((path) => within(path, target))) add(readme.path, target);
  return [...candidates]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([readme, sources]) => ({
      readme,
      changed: changed.includes(readme),
      sources: [...sources].sort(),
    }));
}

function main(args: string[]): void {
  const [mode, ...options] = args;
  let base = "HEAD";
  if (mode !== "check" && mode !== "impact")
    throw new Error("usage: node scripts/readmes.mts <check|impact> [--base <ref>]");
  if (options.length) {
    if (
      mode !== "impact" ||
      options.length !== 2 ||
      options[0] !== "--base" ||
      !options[1] ||
      options[1].startsWith("-")
    )
      throw new Error("impact accepts only --base <ref>");
    base = options[1];
  }
  const root =
    process.env.MW_READMES_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const workspaces = workspaceDirs(root);
  const audit = auditReadmes(root, workspaces);
  if (mode === "check") {
    if (audit.errors.length) throw new Error(audit.errors.join("\n"));
    console.log(
      `readmes:check: ${audit.readmes.length} READMEs; local targets exist (semantic review still required)`,
    );
  } else {
    const changed = changedPaths(root, base);
    console.log(
      JSON.stringify(
        {
          base,
          comparison: "merge-base to working tree, including untracked files",
          changedPaths: changed.length,
          candidates: readmeImpact(audit.readmes, workspaces, changed),
          structuralErrors: audit.errors,
        },
        null,
        2,
      ),
    );
    if (audit.errors.length) process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
