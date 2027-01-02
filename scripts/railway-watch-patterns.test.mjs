// A missed build input can leave a service on its previous image indefinitely.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DockerfileParser } from "dockerfile-ast";
import ts from "typescript";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The root files a build's tools read with no path this file can see: the
 * install reads the lockfile, the workspace file (catalog, overrides, build
 * allow-list, age policy) and the root `package.json` (the pnpm version, the
 * workspace root); turbo reads its own config. Every judged manifest matches
 * each of them, unless its service row leaves one out by name. Kept by hand: a
 * tool that starts reading another root file is not seen from here.
 */
const TOOL_READ_ROOT_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "turbo.json",
];

// Watching the root manifest would rebuild the docs site on every release.
const ROOT_INSTALL_FILES_NOT_WATCHED = ["package.json", "pnpm-workspace.yaml"];

/**
 * The services this file judges: the app directory, the manifests that deploy
 * it, and the tool-read root files its lists leave out on purpose. Backend and
 * worker are one image (`apps/backend/Dockerfile`, ADR-0048) under two start
 * commands, and dev's backend alone has a pre-deploy. A manifest under
 * `railway/` that no row names is red, so a new service cannot arrive unjudged.
 */
const SERVICES = [
  {
    name: "docs",
    appDir: "apps/docs",
    manifests: ["railway/docs.json", "railway/prod/docs.json"],
    leftOut: ROOT_INSTALL_FILES_NOT_WATCHED,
  },
  {
    name: "web",
    appDir: "apps/web",
    manifests: ["railway/web.json", "railway/prod/web.json"],
  },
  {
    name: "backend",
    appDir: "apps/backend",
    manifests: ["railway/backend.json", "railway/prod/backend.json"],
  },
  {
    name: "worker",
    appDir: "apps/backend",
    manifests: ["railway/worker.json", "railway/prod/worker.json"],
  },
];

/**
 * Targets outside a service's packages that only tests read: named here, and
 * watched by no list (a change to one alters no image). `readers` says who may
 * read the target — a list of files, or a pattern over their paths. Held from
 * both sides: any other reader makes the target an ordinary read (red until a
 * list matches it), and a row is red when no judged service reads its target
 * or when a list matches it after all.
 */
const TESTS_ONLY_READS = [
  {
    target: "vitest.base.ts",
    readers: /(?:^|\/)vitest(?:\.[^/]+)?\.config\.ts$/,
    why: "the shared vitest settings, read by the packages' vitest configs",
  },
  {
    target: "scripts/check-int-preconditions.mjs",
    readers: [
      "apps/backend/package.json",
      "apps/web/package.json",
      "packages/db/package.json",
      "packages/jobs/package.json",
      "packages/mcp/package.json",
      "packages/observability/package.json",
      "packages/prompts/package.json",
      "packages/rag/package.json",
      "packages/schema/package.json",
      "packages/vc/package.json",
    ],
    why: "run by the `test:int` script before the integration tests and by the `mutate` script before StrykerJS",
  },
  {
    target: "apps/web/app/locales/en/interestRoom.json",
    readers: ["apps/backend/src/testing/quality-ui-record.ts"],
    why: "the quality UI record names the chat region with the en catalog's label; only tests and the quality jobs run it, from source",
  },
];

const SCRIPT_KINDS = new Map([
  [".ts", ts.ScriptKind.TS],
  [".mts", ts.ScriptKind.TS],
  [".cts", ts.ScriptKind.TS],
  [".tsx", ts.ScriptKind.TSX],
  [".js", ts.ScriptKind.JS],
  [".mjs", ts.ScriptKind.JS],
  [".cjs", ts.ScriptKind.JS],
  [".jsx", ts.ScriptKind.JSX],
]);

/**
 * Tracked files of a service's packages this file does not read, by base name
 * or extension. Anything in neither this list nor a parser's is red: a new
 * kind of file (a shell script, a `.yml` config) is classified before it can
 * read outside its package unseen. A `Dockerfile.dockerignore` names what
 * enters the build context, not a file the build reads; it is written from
 * scripts/image-inputs.mjs, which image-inputs.test.mjs holds to the graph.
 */
const UNREAD_NAMES = new Set([".gitignore", ".gitkeep", "Dockerfile", "Dockerfile.dockerignore"]);
const UNREAD_EXTENSIONS = new Set([
  ".avif",
  ".csv",
  ".docx",
  ".gif",
  ".ico",
  ".jpg",
  ".md",
  ".pdf",
  ".png",
  ".sql",
  ".svg",
  ".tmpl",
  ".txt",
  ".webp",
  ".woff2",
]);
/**
 * Kinds with no parser here that can still name a file to read: taken as
 * plain text. (MDX is read by its `import`/`export` and `<include>` lines.)
 */
const TEXT_EXTENSIONS = new Set([".css", ".yaml"]);
/** The `package.json` fields whose `workspace:` values make another package part of the build. */
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
/** The lines of an MDX file that can read another file: its ESM, and fumadocs' `<include>`. */
const MDX_READ_LINE = /^\s*(?:import|export)\b|<include\b/;
/** The Dockerfile instructions whose words can name a file of the tree to read. */
const DOCKERFILE_READ_KEYWORDS = new Set([
  "ADD",
  "CMD",
  "COPY",
  "ENTRYPOINT",
  "HEALTHCHECK",
  "ONBUILD",
  "RUN",
]);
/** The instructions whose words are paths by position: there a bare word can name a directory. */
const DOCKERFILE_PATH_KEYWORDS = new Set(["ADD", "COPY"]);
/** The commands a Railway manifest can carry, as `[section, key]`. */
const MANIFEST_COMMANDS = [
  ["build", "buildCommand"],
  ["deploy", "preDeployCommand"],
  ["deploy", "startCommand"],
];

const TEST_FILE = /\.test\.[^./]+$/;
/** What an import specifier may leave off or swap: the file a `../` chain names. */
const SPELLINGS = [
  (path) => path,
  (path) => path.replace(/\.js$/, ".ts"),
  (path) => path.replace(/\.js$/, ".tsx"),
  (path) => path.replace(/\.mjs$/, ".mts"),
  (path) => `${path}.ts`,
  (path) => `${path}.tsx`,
  (path) => `${path}.mts`,
  (path) => `${path}.mjs`,
  (path) => `${path}.js`,
  (path) => `${path}.json`,
];

/** git, blind to whatever repository a hook that started this run was pointing at. */
function git(root, args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  const child = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (child.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${root}: ${child.stderr || child.error}`);
  }
  return child.stdout;
}

const lines = (nulSeparated) => nulSeparated.split("\0").filter((name) => name !== "");

function extensionOf(file) {
  const base = posix.basename(file);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot);
}

function stringsOf(sourceFile) {
  const found = [];
  const visit = (node) => {
    const isText =
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node);
    if (isText) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** The strings of one tracked file, or the reason it could not be read. */
function readStrings(root, file) {
  const extension = extensionOf(file);
  let text;
  try {
    text = readFileSync(join(root, file), "utf8");
  } catch (error) {
    return { error: `a tracked file, not readable in the working tree: ${error.code}` };
  }
  if (extension === ".mdx") {
    return { strings: text.split("\n").filter((line) => MDX_READ_LINE.test(line)) };
  }
  if (TEXT_EXTENSIONS.has(extension)) return { strings: [text] };
  let sourceFile;
  if (extension === ".json") sourceFile = ts.parseJsonText(file, text);
  else if (SCRIPT_KINDS.has(extension)) {
    sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      false,
      SCRIPT_KINDS.get(extension),
    );
  } else return { unread: true };
  if (sourceFile.parseDiagnostics.length > 0) {
    const [first] = sourceFile.parseDiagnostics;
    return {
      error: `its own parser refuses it (${ts.flattenDiagnosticMessageText(first.messageText, " ")})`,
    };
  }
  return { strings: stringsOf(sourceFile) };
}

/**
 * Everything `root`'s tracked tree gives the judgement: the tracked files, and
 * whether a repository path names one of them or a directory of them.
 */
function trackedTree(root) {
  const files = lines(git(root, ["ls-files", "-z"]));
  const fileSet = new Set(files);
  const dirs = new Set();
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) dirs.add(dir);
  }
  const under = (path) => files.filter((file) => file === path || file.startsWith(`${path}/`));
  return {
    files,
    fileSet,
    dirs,
    under,
    exists: (path) => fileSet.has(path) || dirs.has(path),
  };
}

/**
 * One tree being judged, and what has been derived from it so far. A read of a
 * package's files or of a Dockerfile is the same for every manifest and every
 * plant on the same tree, so it is made once.
 */
function contextFor(root) {
  return { root, tree: trackedTree(root), memo: new Map() };
}

function memoised(context, key, make) {
  if (!context.memo.has(key)) context.memo.set(key, make());
  return context.memo.get(key);
}

const inside = (dir, path) => path === dir || path.startsWith(`${dir}/`);

/**
 * A `../` chain wherever it is spelled, up to the first character that cannot
 * be part of the path it names. One that names nothing past its dots
 * (`/a/../..`) is a path being walked, not a place being read.
 */
const CHAIN = /(?:\.\.\/)+[^\s"'`,;:()<>[\]{}|&=?#*]*/g;

/** The chains spelled in `text`; one cut short by a glob names the directory it was cut in. */
function chainsIn(text) {
  const chains = [];
  for (const match of text.matchAll(CHAIN)) {
    const [chain] = match;
    if (!/[^./]/.test(chain)) continue;
    const globbed = "*{".includes(text[match.index + chain.length] ?? " ");
    chains.push(globbed ? chain.slice(0, chain.lastIndexOf("/") + 1) : chain);
  }
  return chains;
}

/** The tracked path outside `packageDir` that `chain`, spelled in `file`, names — if any. */
function outsideTarget(tree, packageDir, file, chain) {
  for (let from = posix.dirname(file); inside(packageDir, from); from = posix.dirname(from)) {
    const resolved = posix.normalize(posix.join(from, chain)).replace(/\/$/, "");
    if (resolved === "." || resolved.startsWith("..")) continue;
    const target = SPELLINGS.map((spell) => spell(resolved)).find((path) => tree.exists(path));
    if (inside(packageDir, resolved)) {
      // The package's own file: the chain is answered, and no directory above is tried.
      if (target !== undefined) return undefined;
      continue;
    }
    if (target !== undefined) return target;
  }
  return undefined;
}

/**
 * The workspace packages of the tree: the name each tracked `package.json`
 * below the root carries, to its directory.
 */
function workspacePackages(context) {
  return memoised(context, "packages", () => {
    const packages = new Map();
    for (const file of context.tree.files) {
      if (posix.basename(file) !== "package.json" || posix.dirname(file) === ".") continue;
      let name;
      try {
        ({ name } = JSON.parse(readFileSync(join(context.root, file), "utf8")));
      } catch {
        continue;
      }
      if (typeof name === "string" && !packages.has(name)) packages.set(name, posix.dirname(file));
    }
    return packages;
  });
}

/**
 * The packages a service is built from: the app directory and every package
 * its `workspace:` dependencies reach, to the end. `dirs` maps each directory
 * to the manifest that named it (the app directory to nothing).
 */
function closureOf(context, appDir) {
  return memoised(context, `closure:${appDir}`, () => {
    const packages = workspacePackages(context);
    const dirs = new Map([[appDir, undefined]]);
    const problems = [];
    for (const dir of dirs.keys()) {
      const file = `${dir}/package.json`;
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(join(context.root, file), "utf8"));
      } catch {
        continue;
      }
      for (const field of DEPENDENCY_FIELDS) {
        for (const [name, range] of Object.entries(manifest[field] ?? {})) {
          if (typeof range !== "string" || !range.startsWith("workspace:")) continue;
          const target = packages.get(name);
          if (target === undefined) {
            problems.push(
              `${file}: ${field} names the workspace package ${name}, and no tracked package.json carries that name — the build reads a package this test cannot find`,
            );
          } else if (!dirs.has(target)) dirs.set(target, file);
        }
      }
    }
    return { dirs, problems };
  });
}

/** Follows a tsconfig's relative `extends` to its end, naming every hop outside `packageDir`. */
function followExtends(root, tree, packageDir, start, note, problems) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const parsed = ts.parseConfigFileTextToJson(file, readFileSync(join(root, file), "utf8"));
    if (parsed.error) {
      problems.push(
        `${file}: not readable as a tsconfig (${ts.flattenDiagnosticMessageText(parsed.error.messageText, " ")}), reached from ${start}`,
      );
      return;
    }
    for (const parent of [parsed.config?.extends ?? []].flat()) {
      if (typeof parent !== "string" || !parent.startsWith(".")) continue;
      const resolved = posix.normalize(posix.join(posix.dirname(file), parent));
      const target = [resolved, `${resolved}.json`].find((path) => tree.fileSet.has(path));
      if (target === undefined) continue;
      if (!inside(packageDir, target)) note(target, start);
      visit(target);
    }
  };
  visit(start);
}

const noteInto = (reads) => (target, reader) => {
  if (!reads.has(target)) reads.set(target, new Set());
  reads.get(target).add(reader);
};

/**
 * What the files of the package at `packageDir` read from outside it: `reads`
 * maps each outside path to the files that read it.
 */
function packageReads(context, packageDir) {
  return memoised(context, `package:${packageDir}`, () => {
    const { root, tree } = context;
    const reads = new Map();
    const problems = [];
    const note = noteInto(reads);
    for (const file of tree.under(packageDir)) {
      const base = posix.basename(file);
      if (TEST_FILE.test(base)) continue;
      if (UNREAD_NAMES.has(base) || UNREAD_EXTENSIONS.has(extensionOf(file))) continue;
      const read = readStrings(root, file);
      if (read.unread) {
        problems.push(
          `${file}: a kind of file this test has no reader for — give it a parser, or name it as unread, before it can read outside ${packageDir} unseen`,
        );
        continue;
      }
      if (read.error) {
        problems.push(`${file}: ${read.error}`);
        continue;
      }
      for (const chain of read.strings.flatMap(chainsIn)) {
        const target = outsideTarget(tree, packageDir, file, chain);
        if (target !== undefined) note(target, file);
      }
      if (/^tsconfig.*\.json$/.test(base)) {
        followExtends(root, tree, packageDir, file, note, problems);
      }
    }
    return { reads, problems };
  });
}

/** Where one word of a command ends: whitespace, quotes and the shell's and JSON's punctuation. */
const WORD_BREAK = /[\s"'`;&|()<>{}$=,[\]\\]+/;
const wordsOf = (text) => text.split(WORD_BREAK).filter((word) => word !== "");

/**
 * The tracked path a command's word names from the repository root, if any: a
 * file, a directory spelled with a slash (one cut short by a glob names the
 * directory it was cut in), or a workspace package by its name, with or
 * without turbo's and pnpm's `...`. A lone `.` is the whole tree and names
 * nothing; an absolute path is the image's, and a `..` leaves the root.
 * `bareDirectories` is for the words that are paths by position (a `COPY`
 * source): there a bare word names a directory too.
 */
function pathNamedBy(context, word, bareDirectories = false) {
  const packageDir = workspacePackages(context).get(word.replace(/^\.\.\.|\.\.\.$/g, ""));
  if (packageDir !== undefined) return packageDir;
  let path = word.replace(/^\.\//, "");
  if (path.includes("*")) path = path.slice(0, path.lastIndexOf("/", path.indexOf("*")) + 1);
  path = path.replace(/\/+$/, "");
  if (path === "" || path === "." || path.startsWith("/") || path.startsWith("-")) return undefined;
  if (path.split("/").includes("..")) return undefined;
  // A bare word is an argument far more often than a directory (`--name docs`).
  if (!word.includes("/") && !bareDirectories) {
    return context.tree.fileSet.has(path) ? path : undefined;
  }
  return context.tree.exists(path) ? path : undefined;
}

/**
 * The root script a `pnpm run <name>` (or its short form `pnpm <name>`) among
 * `words` names, if any. A word after a flag that is neither `run` nor a root
 * script is taken as the flag's value (`--loglevel error`), before `run` and
 * after it.
 */
function pnpmScriptNamed(words, scripts) {
  const start = words.indexOf("pnpm");
  if (start === -1) return undefined;
  let sawRun = false;
  for (let index = start + 1; index < words.length; index += 1) {
    const word = words[index];
    // A filtered run is a package's script, not the root's.
    if (word === "--filter" || word === "-F") return undefined;
    if (word.startsWith("-")) continue;
    if (word === "run" && !sawRun) {
      sawRun = true;
      continue;
    }
    if (Object.hasOwn(scripts, word)) return word;
    if (words[index - 1].startsWith("-")) continue;
    // After `run`, a script the root does not have; before it, another pnpm
    // command (`exec`, `install`). Either way no root script is run.
    return undefined;
  }
  return undefined;
}

/** The root `package.json`'s scripts, or none when there is no such file to parse. */
function rootScripts(context) {
  return memoised(context, "root-scripts", () => {
    try {
      const manifest = JSON.parse(readFileSync(join(context.root, "package.json"), "utf8"));
      return manifest.scripts ?? {};
    } catch {
      return {};
    }
  });
}

/**
 * Reads one command: every word that names a tracked path, and every root
 * script it runs through `pnpm`, followed through the scripts that one runs
 * and its `pre` and `post` scripts.
 */
function readCommand(
  context,
  text,
  reader,
  note,
  { bareDirectories = false, seen = new Set() } = {},
) {
  for (const word of wordsOf(text)) {
    const path = pathNamedBy(context, word, bareDirectories);
    if (path !== undefined) note(path, reader);
  }
  const scripts = rootScripts(context);
  for (const segment of text.split(/[;&|\n]+/)) {
    const named = pnpmScriptNamed(wordsOf(segment), scripts);
    if (named === undefined) continue;
    note("package.json", reader);
    // pnpm runs a script's `pre` and `post` scripts with it.
    for (const name of [`pre${named}`, named, `post${named}`]) {
      if (typeof scripts[name] !== "string" || seen.has(name)) continue;
      seen.add(name);
      readCommand(context, scripts[name], `package.json (the ${name} script)`, note, { seen });
    }
  }
}

/**
 * The instructions of the Dockerfile at `path` that can name a file to read:
 * each one's arguments as the parser splits them (which leaves out its flags
 * and the comment lines a continued instruction may carry), and whether its
 * words are paths by position.
 */
function dockerfileCommands(context, path) {
  return memoised(context, `dockerfile:${path}`, () => {
    let text;
    try {
      text = readFileSync(join(context.root, path), "utf8");
    } catch (error) {
      return { commands: [], problems: [`${path}: a tracked file, not readable: ${error.code}`] };
    }
    const commands = DockerfileParser.parse(text)
      .getInstructions()
      .filter((instruction) => DOCKERFILE_READ_KEYWORDS.has(instruction.getKeyword()))
      // A copy from another stage reads that stage, not the tree.
      .filter((instruction) => (instruction.getFromFlag?.() ?? null) === null)
      .map((instruction) => {
        const words = instruction.getArguments().map((argument) => argument.getValue());
        // An `ONBUILD` carries the instruction it defers as its first word.
        const keyword =
          instruction.getKeyword() === "ONBUILD"
            ? (words[0] ?? "").toUpperCase()
            : instruction.getKeyword();
        return { pathsByPosition: DOCKERFILE_PATH_KEYWORDS.has(keyword), text: words.join(" ") };
      });
    return { commands, problems: [] };
  });
}

/** The tracked paths the script at `file` spells with `./` or `../`, from its own directory. */
function scriptReads(context, file) {
  return memoised(context, `script:${file}`, () => {
    const read = readStrings(context.root, file);
    if (read.error) return { targets: [], problems: [`${file}: ${read.error}`] };
    const targets = new Set();
    for (const string of read.strings) {
      const spelled = chainsIn(string);
      // A `./` with nothing after it (a prefix being tested, a template's head) names no file.
      if (/^\.\/[^?#*{]/.test(string)) spelled.push(string.split(/[?#*{]/)[0]);
      for (const path of spelled) {
        const resolved = posix.normalize(posix.join(posix.dirname(file), path)).replace(/\/$/, "");
        if (resolved === "." || resolved.startsWith("..")) continue;
        const target = SPELLINGS.map((spell) => spell(resolved)).find((p) =>
          context.tree.exists(p),
        );
        if (target !== undefined && target !== file) targets.add(target);
      }
    }
    return { targets: [...targets], problems: [] };
  });
}

const rowFor = (rows, target) => rows.find((row) => row.target === target);
const mayRead = (row, reader) =>
  Array.isArray(row.readers) ? row.readers.includes(reader) : row.readers.test(reader);

/**
 * What one manifest's service reads from outside its packages: `reads` maps
 * each outside path to its readers, `closure` is the packages themselves.
 */
function manifestReads(context, service, manifest, config, testsOnlyReads) {
  const { tree } = context;
  const closure = closureOf(context, service.appDir);
  const problems = [...closure.problems];
  const reads = new Map();
  const add = noteInto(reads);
  const closureDirs = [...closure.dirs.keys()];
  // A path inside the service's packages is held whole by the list already.
  const note = (target, reader) => {
    if (!closureDirs.some((dir) => inside(dir, target))) add(target, reader);
  };
  for (const dir of closureDirs) {
    const own = packageReads(context, dir);
    problems.push(...own.problems);
    for (const [target, readers] of own.reads) for (const reader of readers) note(target, reader);
  }
  const dockerfile = config.build?.dockerfilePath;
  if (typeof dockerfile === "string" && tree.fileSet.has(dockerfile)) {
    const read = dockerfileCommands(context, dockerfile);
    problems.push(...read.problems);
    for (const { pathsByPosition, text } of read.commands) {
      readCommand(context, text, dockerfile, note, { bareDirectories: pathsByPosition });
    }
  }
  for (const [section, key] of MANIFEST_COMMANDS) {
    const command = config[section]?.[key];
    if (typeof command === "string") {
      readCommand(context, command, `${manifest} (${section}.${key})`, note);
    }
  }
  // The next hop. A target only tests read is named, not followed.
  const followed = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [target, readers] of [...reads]) {
      if (followed.has(target) || !tree.fileSet.has(target)) continue;
      const row = rowFor(testsOnlyReads, target);
      if (row !== undefined && [...readers].every((reader) => mayRead(row, reader))) continue;
      followed.add(target);
      const kind = extensionOf(target);
      if (!SCRIPT_KINDS.has(kind)) {
        const classified =
          kind === ".json" ||
          kind === ".mdx" ||
          TEXT_EXTENSIONS.has(kind) ||
          UNREAD_EXTENSIONS.has(kind) ||
          UNREAD_NAMES.has(posix.basename(target));
        if (!classified) {
          problems.push(
            `${target}: read by ${[...readers].sort()[0]}, and a kind of file this test has no reader for — what it reads in turn would go unseen. Give the kind a parser, or name it as unread`,
          );
        }
        continue;
      }
      grew = true;
      const next = scriptReads(context, target);
      problems.push(...next.problems);
      for (const path of next.targets) note(path, target);
    }
  }
  return { reads, closure, problems };
}

/** Up to three names, and how many more there are. */
function shown(names, joiner) {
  const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
  return `${names.slice(0, 3).join(joiner)}${more}`;
}

function uncoveredMessage(manifest, subject, files) {
  return `${manifest}: no watch pattern matches ${subject} — a change there would not deploy the service (unmatched: ${shown(files, ", ")})`;
}

/** Holds one manifest of one service against what the service reads. */
function judgeManifest(context, service, manifest, config, derived, testsOnlyReads) {
  const { root, tree } = context;
  const findings = [];
  const build = config.build ?? {};
  const patterns = build.watchPatterns;
  if (!Array.isArray(patterns) || patterns.length === 0) {
    return [
      `${manifest}: no build.watchPatterns — every push would deploy the ${service.name} service`,
    ];
  }
  const matchedBy = (some) =>
    memoised(
      context,
      `matched:${JSON.stringify(some)}`,
      () =>
        new Set(
          lines(git(root, ["ls-files", "-z", "-c", "-i", ...some.flatMap((p) => ["-x", p])])),
        ),
    );
  const covered = matchedBy(patterns);
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) continue;
    if (matchedBy([pattern]).size === 0) {
      findings.push(
        `${manifest}: the watch pattern ${JSON.stringify(pattern)} matches no tracked file — it watches nothing (a renamed or removed path?)`,
      );
    }
  }
  const missingFrom = (files) => files.filter((file) => !covered.has(file));
  for (const [dir, namedBy] of derived.closure.dirs) {
    const missing = missingFrom(tree.under(dir));
    if (missing.length === 0) continue;
    const subject =
      namedBy === undefined
        ? `the app directory ${dir}`
        : `the package directory ${dir}, which the build reads through the workspace: dependency in ${namedBy}`;
    findings.push(uncoveredMessage(manifest, subject, missing));
  }
  const dockerfile = build.dockerfilePath;
  if (typeof dockerfile === "string") {
    if (!tree.fileSet.has(dockerfile)) {
      findings.push(`${manifest}: build.dockerfilePath ${dockerfile} is not a tracked file`);
    } else if (!covered.has(dockerfile)) {
      findings.push(uncoveredMessage(manifest, "its own build.dockerfilePath", [dockerfile]));
    }
  }
  const leftOut = service.leftOut ?? [];
  for (const file of TOOL_READ_ROOT_FILES) {
    if (leftOut.includes(file)) {
      if (covered.has(file)) {
        findings.push(
          `${manifest}: matches the root ${file}, which the ${service.name} lists leave out on purpose (ROOT_INSTALL_FILES_NOT_WATCHED says why). Take the pattern out, or change the decision and the service's row together`,
        );
      }
    } else if (!covered.has(file)) {
      findings.push(
        `${uncoveredMessage(manifest, `the root ${file}, which the image's install and build read`, [file])}. Add a pattern for it`,
      );
    }
  }
  for (const [target, readers] of [...derived.reads].sort(([a], [b]) => a.localeCompare(b))) {
    const missing = missingFrom(tree.under(target));
    const row = rowFor(testsOnlyReads, target);
    let named = [...readers].sort();
    if (row !== undefined) {
      if (missing.length === 0) {
        findings.push(
          `${manifest}: matches ${target}, which this test names as read by tests only (TESTS_ONLY_READS: ${row.why}) — a change there would deploy the service and alter no image. Take the pattern out, or drop the row`,
        );
        continue;
      }
      named = named.filter((reader) => !mayRead(row, reader));
      if (named.length === 0) continue;
    }
    if (missing.length === 0) continue;
    const excused =
      row === undefined
        ? ""
        : `; TESTS_ONLY_READS names other readers of it (${row.why}) — if this one is a test's too, add it to the row`;
    findings.push(
      `${uncoveredMessage(
        manifest,
        `${target}, which ${shown(named, " and ")} reads`,
        missing,
      )}. Add a pattern for it; if the string there is not a read, spell it in two pieces or reword it${excused}`,
    );
  }
  return findings;
}

/**
 * Every disagreement between the Railway manifests of `root` and what their
 * services read. Empty means every list covers its service.
 * `context` carries what an earlier call on the same tree already derived.
 */
function judgeWatchPatterns(
  root,
  { services = SERVICES, testsOnlyReads = TESTS_ONLY_READS, context = contextFor(root) } = {},
) {
  const { tree } = context;
  const findings = [];
  const named = new Set(services.flatMap((service) => service.manifests));
  for (const manifest of tree.under("railway").filter((file) => file.endsWith(".json"))) {
    if (named.has(manifest)) continue;
    findings.push(
      `${manifest}: a Railway manifest no service row of this test names — add it to the row of the service it deploys (SERVICES), so its list is judged`,
    );
  }
  const read = new Set();
  for (const service of services) {
    for (const manifest of service.manifests) {
      if (!tree.fileSet.has(manifest)) {
        findings.push(
          `${manifest}: named by this test and not a tracked file — drop or rename its row`,
        );
        continue;
      }
      const config = JSON.parse(readFileSync(join(root, manifest), "utf8"));
      const derived = manifestReads(context, service, manifest, config, testsOnlyReads);
      for (const target of derived.reads.keys()) read.add(target);
      findings.push(...derived.problems);
      findings.push(...judgeManifest(context, service, manifest, config, derived, testsOnlyReads));
    }
  }
  for (const row of testsOnlyReads) {
    if (read.has(row.target)) continue;
    findings.push(
      `TESTS_ONLY_READS: no judged service reads ${row.target} any more — drop its row`,
    );
  }
  // Backend and worker share their packages, so one problem there is found twice.
  return [...new Set(findings)];
}

// --- fixtures ----------------------------------------------------------------

const DOCS_SERVICE = {
  name: "docs",
  appDir: "apps/docs",
  manifests: ["railway/docs.json"],
  leftOut: ROOT_INSTALL_FILES_NOT_WATCHED,
};
const DOCS_ONLY = { services: [DOCS_SERVICE], testsOnlyReads: [] };

const manifestWith = (watchPatterns, dockerfilePath = "apps/docs/Dockerfile") => ({
  build: { builder: "DOCKERFILE", dockerfilePath, watchPatterns },
});

/** A docs app that reads one contracts directory and extends the root tsconfig. */
const BASE_TREE = {
  "apps/docs/Dockerfile": "FROM scratch\n",
  "apps/docs/package.json": '{ "name": "docs" }\n',
  "apps/docs/tsconfig.json": '{\n  // the base\n  "extends": "../../tsconfig.base.json"\n}\n',
  "apps/docs/scripts/sync-contracts.mjs":
    'const src = new URL("../../../packages/schema/contracts/", import.meta.url);\nconst dest = new URL("../contracts/", import.meta.url);\nexport { dest, src };\n',
  "packages/schema/contracts/job.v1.schema.json": "{}\n",
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "tsconfig.base.json": "{}\n",
  "turbo.json": "{}\n",
};

const FULL_PATTERNS = [
  "apps/docs/**",
  "packages/schema/contracts/**",
  "pnpm-lock.yaml",
  "turbo.json",
  "tsconfig.base.json",
  "railway/**",
];

/**
 * Runs `body` over a temporary git repository holding `files` (path → text, or
 * an object written as JSON) and removes it, green or red.
 */
function withRepo(files, body) {
  const root = mkdtempSync(join(tmpdir(), "railway-watch-patterns-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(
        join(root, path),
        typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`,
      );
    }
    git(root, ["init", "-q"]);
    git(root, ["add", "-A"]);
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const judgeFixture = (files, options = DOCS_ONLY) =>
  withRepo(files, (root) => judgeWatchPatterns(root, options));

test("fixture: a list that covers the app, its Dockerfile and both outside reads is clean", () => {
  assert.deepEqual(
    judgeFixture({
      ...BASE_TREE,
      "railway/docs.json": manifestWith(FULL_PATTERNS),
    }),
    [],
  );
});

test("fixture: a docs list without the contracts directory is red, naming manifest, directory and reader", () => {
  const findings = judgeFixture({
    ...BASE_TREE,
    "railway/docs.json": manifestWith(
      FULL_PATTERNS.filter((p) => p !== "packages/schema/contracts/**"),
    ),
  });
  assert.equal(findings.length, 1, findings.join("\n"));
  assert.match(findings[0], /^railway\/docs\.json: /);
  assert.match(findings[0], /packages\/schema\/contracts, which /);
  assert.match(findings[0], /apps\/docs\/scripts\/sync-contracts\.mjs reads/);
  assert.match(findings[0], /unmatched: packages\/schema\/contracts\/job\.v1\.schema\.json/);
});

test("fixture: a build script that starts reading an unwatched directory is red; the same read from a test file is not", () => {
  const read =
    'import { join } from "node:path";\nexport const tools = join(import.meta.dirname, "../../../packages/mcp/contracts/tools");\n';
  const tree = {
    ...BASE_TREE,
    "packages/mcp/contracts/tools/save.v1.json": "{}\n",
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  };
  const fromScript = judgeFixture({
    ...tree,
    "apps/docs/scripts/sync-mcp-tools.mjs": read,
  });
  assert.equal(fromScript.length, 1, fromScript.join("\n"));
  assert.match(
    fromScript[0],
    /packages\/mcp\/contracts\/tools, which apps\/docs\/scripts\/sync-mcp-tools\.mjs reads/,
  );

  assert.deepEqual(judgeFixture({ ...tree, "apps/docs/scripts/mcp-tools.test.mjs": read }), []);
});

test("fixture: a chain joined onto the app's root, and one inside a package.json script, are both read", () => {
  const tree = {
    ...BASE_TREE,
    "packages/mcp/contracts/tools/save.v1.json": "{}\n",
    "scripts/shared.mjs": "export {};\n",
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  };
  const findings = judgeFixture({
    ...tree,
    "apps/docs/scripts/browser.mts":
      'declare const DOCS_ROOT: string;\nexport const tools: string = [DOCS_ROOT, "../../packages/mcp/contracts/tools"].join("/");\n',
    "apps/docs/package.json":
      '{ "scripts": { "prebuild": "node ../../scripts/shared.mjs --all" } }\n',
  });
  assert.equal(findings.length, 2, findings.join("\n"));
  assert.match(
    findings[0],
    /packages\/mcp\/contracts\/tools, which apps\/docs\/scripts\/browser\.mts reads/,
  );
  assert.match(findings[1], /scripts\/shared\.mjs, which apps\/docs\/package\.json reads/);
});

test("fixture: an import that leaves the app is read through the extension it leaves off", () => {
  const findings = judgeFixture({
    ...BASE_TREE,
    "packages/schema/src/boundary/indexnow.ts": "export const key = 1;\n",
    "apps/docs/lib/key.ts":
      'export { key } from "../../../packages/schema/src/boundary/indexnow.js";\n',
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  });
  assert.equal(findings.length, 1, findings.join("\n"));
  assert.match(
    findings[0],
    /packages\/schema\/src\/boundary\/indexnow\.ts, which apps\/docs\/lib\/key\.ts reads/,
  );
});

test("fixture: a tsconfig whose extends leaves the app uncovered is red, and the chain is followed to its end", () => {
  const withoutBase = judgeFixture({
    ...BASE_TREE,
    "railway/docs.json": manifestWith(FULL_PATTERNS.filter((p) => p !== "tsconfig.base.json")),
  });
  assert.equal(withoutBase.length, 1, withoutBase.join("\n"));
  assert.match(withoutBase[0], /tsconfig\.base\.json, which apps\/docs\/tsconfig\.json reads/);

  const secondHop = judgeFixture({
    ...BASE_TREE,
    "tsconfig.base.json": '{ "extends": ["./config/strict"] }\n',
    "config/strict.json": "{}\n",
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  });
  assert.equal(secondHop.length, 1, secondHop.join("\n"));
  assert.match(secondHop[0], /config\/strict\.json, which apps\/docs\/tsconfig\.json reads/);
});

test("fixture: a pattern that matches no tracked file is red", () => {
  const findings = judgeFixture({
    ...BASE_TREE,
    "railway/docs.json": manifestWith([...FULL_PATTERNS, "packages/mcp/contracts/**"]),
  });
  assert.equal(findings.length, 1, findings.join("\n"));
  assert.match(
    findings[0],
    /the watch pattern "packages\/mcp\/contracts\/\*\*" matches no tracked file/,
  );
});

test("fixture: a dockerfilePath no pattern matches is red, and so is one that is not tracked", () => {
  const tree = { ...BASE_TREE, "docker/Dockerfile": "FROM scratch\n" };
  const unmatched = judgeFixture({
    ...tree,
    "railway/docs.json": manifestWith(FULL_PATTERNS, "docker/Dockerfile"),
  });
  assert.equal(unmatched.length, 1, unmatched.join("\n"));
  assert.match(unmatched[0], /its own build\.dockerfilePath/);
  assert.match(unmatched[0], /unmatched: docker\/Dockerfile/);

  const missing = judgeFixture({
    ...tree,
    "railway/docs.json": manifestWith(FULL_PATTERNS, "docker/Dockerfile.docs"),
  });
  assert.equal(missing.length, 1, missing.join("\n"));
  assert.match(missing[0], /docker\/Dockerfile\.docs is not a tracked file/);
});

test("fixture: an app file the list does not match, and a list with no patterns, are red", () => {
  const narrow = judgeFixture({
    ...BASE_TREE,
    "railway/docs.json": manifestWith([
      "apps/docs/scripts/**",
      "apps/docs/Dockerfile",
      "packages/schema/contracts/**",
      "pnpm-lock.yaml",
      "turbo.json",
      "tsconfig.base.json",
    ]),
  });
  assert.equal(narrow.length, 1, narrow.join("\n"));
  assert.match(narrow[0], /the app directory apps\/docs/);
  assert.match(narrow[0], /unmatched: apps\/docs\/package\.json, apps\/docs\/tsconfig\.json/);

  const none = judgeFixture({
    ...BASE_TREE,
    "railway/docs.json": { build: {} },
  });
  assert.equal(none.length, 1, none.join("\n"));
  assert.match(none[0], /no build\.watchPatterns/);
});

test("fixture: a manifest no service row names is red, and so is a row with no manifest behind it", () => {
  const tree = {
    ...BASE_TREE,
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  };
  const ninth = judgeFixture({
    ...tree,
    "railway/prod/search.json": manifestWith(["**"]),
  });
  assert.equal(ninth.length, 1, ninth.join("\n"));
  assert.match(
    ninth[0],
    /^railway\/prod\/search\.json: a Railway manifest no service row of this test names/,
  );

  const gone = judgeFixture(tree, {
    ...DOCS_ONLY,
    services: [{ ...DOCS_SERVICE, manifests: ["railway/docs.json", "railway/prod/docs.json"] }],
  });
  assert.equal(gone.length, 1, gone.join("\n"));
  assert.match(gone[0], /^railway\/prod\/docs\.json: named by this test and not a tracked file/);
});

test("fixture: a kind of file with no reader, and a script its parser refuses, are red", () => {
  const tree = {
    ...BASE_TREE,
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  };
  const shell = judgeFixture({
    ...tree,
    "apps/docs/scripts/sync.sh": "cp -r ../../packages .\n",
  });
  assert.equal(shell.length, 1, shell.join("\n"));
  assert.match(
    shell[0],
    /^apps\/docs\/scripts\/sync\.sh: a kind of file this test has no reader for/,
  );

  const broken = judgeFixture({
    ...tree,
    "apps/docs/scripts/broken.mjs": "const = ;\n",
  });
  assert.equal(broken.length, 1, broken.join("\n"));
  assert.match(broken[0], /^apps\/docs\/scripts\/broken\.mjs: its own parser refuses it/);
});

test("fixture: a chain is found wherever it is spelled — mid-string, in a template, behind a flag, before a glob or a query", () => {
  const spellings = {
    "apps/docs/scripts/a.mjs":
      'export const a = import.meta.dirname + "/../../../packages/ui/src";\n',
    "apps/docs/scripts/b.mjs":
      "const here = import.meta.dirname;\nexport const b = `${here}/../../../packages/ui/src`;\n",
    "apps/docs/scripts/c.mjs":
      'export const c = new URL("./../../../packages/ui/src/", import.meta.url);\n',
    "apps/docs/scripts/d.mjs": 'export const d = "../../../packages/ui/src/a.css?inline";\n',
    "apps/docs/tsconfig.json":
      '{ "extends": "../../tsconfig.base.json", "include": ["../../packages/ui/src/**/*.tsx"] }\n',
    "apps/docs/package.json":
      '{ "scripts": { "prebuild": "cp ../../packages/ui/src/*.css public/ && node --import=../../packages/ui/src/gen.mjs x" } }\n',
  };
  const outside = {
    "packages/ui/src/a.css": "a {}\n",
    "packages/ui/src/gen.mjs": "export {};\n",
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  };
  for (const [file, text] of Object.entries(spellings)) {
    const findings = judgeFixture({ ...BASE_TREE, ...outside, [file]: text });
    assert.ok(findings.length >= 1, `${file}: the read went unseen`);
    for (const finding of findings) {
      assert.match(finding, /packages\/ui\/src(\/\S+)?, which /, `${file}: ${finding}`);
      assert.ok(finding.includes(`${file} reads`), `${file}: ${finding}`);
      assert.match(
        finding,
        /if the string there is not a read, spell it in two pieces or reword it$/,
      );
    }
  }
});

test("fixture: CSS and MDX are read as text; a path only walked, and an image, are not reads", () => {
  const tree = {
    ...BASE_TREE,
    "packages/ui/styles.css": "a {}\n",
    "packages/ui/src/note.mdx": "note\n",
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  };
  const css = judgeFixture({
    ...tree,
    "apps/docs/app/global.css":
      '@import "../../../packages/ui/styles.css";\n@source "../node_modules/x/**/*.js";\n',
  });
  assert.equal(css.length, 1, css.join("\n"));
  assert.match(css[0], /packages\/ui\/styles\.css, which apps\/docs\/app\/global\.css reads/);

  const mdx = judgeFixture({
    ...tree,
    "apps/docs/content/docs/en/page.mdx":
      'import Note from "../../../../../packages/ui/src/note.mdx";\n\n# Page\n\n<Note />\n',
  });
  assert.equal(mdx.length, 1, mdx.join("\n"));
  assert.match(
    mdx[0],
    /packages\/ui\/src\/note\.mdx, which apps\/docs\/content\/docs\/en\/page\.mdx reads/,
  );

  const included = judgeFixture({
    ...tree,
    "apps/docs/content/docs/en/page.mdx":
      "# Page\n\n<include>../../../../../packages/ui/src/note.mdx</include>\n",
  });
  assert.equal(included.length, 1, included.join("\n"));
  assert.match(included[0], /packages\/ui\/src\/note\.mdx, which /);

  assert.deepEqual(
    judgeFixture({
      ...tree,
      "package.json": '{ "name": "root" }\n',
      "apps/docs/app/[lang]/version.ts": 'export { default } from "../../package.json";\n',
      "apps/docs/content/docs/en/prose.mdx":
        "# Run\n\n```bash\npsql < ../../../../../packages/ui/src/note.mdx\n```\n\nSee `../../../../../packages/ui` and [ui](../../../../../packages/ui/styles.css).\n",
      "apps/docs/scripts/names.mts":
        'export const walked = (segment: string, path: string): string[] => [`/a/${segment}/../..${path}`, `${path}/${segment}/../.`, "/x/../.."];\n',
      "apps/docs/public/logo.png": "not really a png\n",
      "apps/docs/README.md": "See [the base](../../tsconfig.base.json) and ../../packages/ui.\n",
    }),
    [],
  );
});

test("fixture: a workspace dependency makes its package's directory part of the build, and so does that package's own dependency", () => {
  const tree = {
    ...BASE_TREE,
    "apps/docs/package.json":
      '{ "dependencies": { "next": "^16.0.0", "@matchwire/schema": "workspace:*" } }\n',
    "packages/schema/package.json":
      '{ "name": "@matchwire/schema", "devDependencies": { "@matchwire/edition": "workspace:^" } }\n',
    "packages/schema/src/index.ts": "export const job = 1;\n",
    "packages/edition/package.json": '{ "name": "@matchwire/edition" }\n',
    "packages/edition/src/index.ts": "export const edition = 1;\n",
  };
  const findings = judgeFixture({ ...tree, "railway/docs.json": manifestWith(FULL_PATTERNS) });
  assert.equal(findings.length, 2, findings.join("\n"));
  assert.match(
    findings[0],
    /^railway\/docs\.json: no watch pattern matches the package directory packages\/schema, which the build reads through the workspace: dependency in apps\/docs\/package\.json/,
  );
  assert.match(
    findings[0],
    /unmatched: packages\/schema\/package\.json, packages\/schema\/src\/index\.ts\)$/,
  );
  assert.match(
    findings[1],
    /the package directory packages\/edition, which the build reads through the workspace: dependency in packages\/schema\/package\.json/,
  );

  assert.deepEqual(
    judgeFixture({
      ...tree,
      "railway/docs.json": manifestWith([...FULL_PATTERNS, "packages/**"]),
    }),
    [],
  );

  const unknown = judgeFixture({
    ...BASE_TREE,
    "apps/docs/package.json": '{ "dependencies": { "@matchwire/gone": "workspace:*" } }\n',
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  });
  assert.equal(unknown.length, 1, unknown.join("\n"));
  assert.match(
    unknown[0],
    /^apps\/docs\/package\.json: dependencies names the workspace package @matchwire\/gone, and no tracked package\.json carries that name/,
  );
});

test("fixture: a package the service reaches is read as the app is — its chains, from its own root", () => {
  const findings = judgeFixture({
    ...BASE_TREE,
    "apps/docs/package.json": '{ "dependencies": { "@matchwire/schema": "workspace:*" } }\n',
    "packages/schema/package.json": '{ "name": "@matchwire/schema" }\n',
    "packages/schema/scripts/gen.mjs":
      'export const shared = new URL("../../../scripts/shared.mjs", import.meta.url);\nexport const own = new URL("../../schema/package.json", import.meta.url);\nexport const app = new URL("../../../apps/docs/package.json", import.meta.url);\n',
    "scripts/shared.mjs": "export {};\n",
    "railway/docs.json": manifestWith([...FULL_PATTERNS, "packages/schema/**"]),
  });
  assert.equal(findings.length, 1, findings.join("\n"));
  assert.match(
    findings[0],
    /scripts\/shared\.mjs, which packages\/schema\/scripts\/gen\.mjs reads/,
  );
});

test("fixture: a Dockerfile whose RUN names a script outside the list is red; the same script on the list is clean", () => {
  const tree = {
    ...BASE_TREE,
    "apps/docs/Dockerfile":
      'FROM node AS build\n# node scripts/commented.mjs is a comment\nCOPY . .\nENV NOTE="scripts/commented.mjs"\nRUN pnpm install --frozen-lockfile \\\n    && peers="$(node scripts/peers.mjs apps/docs)" \\\n    && pnpm exec turbo run build $peers\nCOPY --from=build --chown=node:node /app ./\nCMD ["node", "--import", "./scripts/boot.mjs", "server.mts"]\n',
    "scripts/boot.mjs": "export {};\n",
    "scripts/commented.mjs": "export {};\n",
    "scripts/peers.mjs": "export {};\n",
  };
  const findings = judgeFixture({ ...tree, "railway/docs.json": manifestWith(FULL_PATTERNS) });
  assert.equal(findings.length, 2, findings.join("\n"));
  assert.match(
    findings[0],
    /^railway\/docs\.json: no watch pattern matches scripts\/boot\.mjs, which apps\/docs\/Dockerfile reads/,
  );
  assert.match(findings[1], /scripts\/peers\.mjs, which apps\/docs\/Dockerfile reads/);

  assert.deepEqual(
    judgeFixture({
      ...tree,
      "railway/docs.json": manifestWith([
        ...FULL_PATTERNS,
        "scripts/boot.mjs",
        "scripts/peers.mjs",
      ]),
    }),
    [],
  );
});

test("fixture: a COPY source is a directory by a bare word; a RUN's bare word, a copy from another stage and a comment inside a continued RUN are not reads", () => {
  const tree = {
    ...BASE_TREE,
    "guides/guide.md": "# Guide\n",
    "scripts/probe.mjs": "export {};\n",
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  };
  const dockerfile = (lines) => ["FROM node", "COPY . .", ...lines, ""].join("\n");
  const copied = judgeFixture({
    ...tree,
    "apps/docs/Dockerfile": dockerfile(["COPY guides /app/guides"]),
  });
  assert.equal(copied.length, 1, copied.join("\n"));
  assert.match(
    copied[0],
    /^railway\/docs\.json: no watch pattern matches guides, which apps\/docs\/Dockerfile reads .*\(unmatched: guides\/guide\.md\)/,
  );

  assert.deepEqual(
    judgeFixture({
      ...tree,
      "apps/docs/Dockerfile": dockerfile([
        "COPY --from=build guides /app/guides",
        "RUN echo guides \\",
        "    # node scripts/probe.mjs was here \\",
        "    && echo done",
      ]),
    }),
    [],
  );

  const probed = judgeFixture({
    ...tree,
    "apps/docs/Dockerfile": dockerfile([
      "HEALTHCHECK CMD node scripts/probe.mjs",
      "ONBUILD COPY guides /app/guides",
    ]),
  });
  assert.equal(probed.length, 2, probed.join("\n"));
  assert.match(probed[0], /matches guides, which apps\/docs\/Dockerfile reads/);
  assert.match(probed[1], /scripts\/probe\.mjs, which apps\/docs\/Dockerfile reads/);
});

/** A docs manifest whose pre-deploy runs a root script. */
const withPreDeploy = (watchPatterns) => ({
  ...manifestWith(watchPatterns),
  deploy: { preDeployCommand: "pnpm run x" },
});
/** The docs service with nothing left out: its lists owe every tool-read root file. */
const NOTHING_LEFT_OUT = {
  ...DOCS_ONLY,
  services: [{ ...DOCS_SERVICE, leftOut: [] }],
};
const ROOT_FILES = {
  "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
};
const ROOT_PATTERNS = [...FULL_PATTERNS, "/package.json", "pnpm-workspace.yaml"];

test("fixture: a pre-deploy `pnpm run` reads the root package.json and the script it runs, through a nested run", () => {
  const tree = {
    ...BASE_TREE,
    ...ROOT_FILES,
    "package.json": {
      scripts: {
        x: "pnpm run migrate && pnpm --filter @matchwire/db seed -- --name scripts",
        migrate: "node scripts/y.mjs",
        unused: "node scripts/unused.mjs",
        prehooked: "node scripts/before.mjs",
        hooked: "node scripts/y.mjs",
        posthooked: "node scripts/after.mjs",
      },
    },
    "scripts/after.mjs": "export {};\n",
    "scripts/before.mjs": "export {};\n",
    "scripts/unused.mjs": "export {};\n",
    "scripts/y.mjs": "export {};\n",
  };
  assert.deepEqual(
    judgeFixture(
      { ...tree, "railway/docs.json": withPreDeploy([...ROOT_PATTERNS, "scripts/y.mjs"]) },
      NOTHING_LEFT_OUT,
    ),
    [],
  );

  const withoutScript = judgeFixture(
    { ...tree, "railway/docs.json": withPreDeploy(ROOT_PATTERNS) },
    NOTHING_LEFT_OUT,
  );
  assert.equal(withoutScript.length, 1, withoutScript.join("\n"));
  assert.match(
    withoutScript[0],
    /^railway\/docs\.json: no watch pattern matches scripts\/y\.mjs, which package\.json \(the migrate script\) reads/,
  );

  // The docs row leaves the root package.json out as a tool-read file; the
  // pre-deploy reading it is a read all the same.
  const withoutRoot = judgeFixture({
    ...tree,
    "railway/docs.json": withPreDeploy([...FULL_PATTERNS, "scripts/y.mjs"]),
  });
  assert.equal(withoutRoot.length, 1, withoutRoot.join("\n"));
  assert.match(
    withoutRoot[0],
    /^railway\/docs\.json: no watch pattern matches package\.json, which package\.json \(the x script\) and railway\/docs\.json \(deploy\.preDeployCommand\) reads/,
  );

  // The short form behind a flag that takes a value, another pnpm command that
  // runs no root script, and a start command that names a file itself.
  const short = judgeFixture(
    {
      ...tree,
      "railway/docs.json": {
        ...manifestWith(ROOT_PATTERNS),
        deploy: {
          preDeployCommand: "pnpm --loglevel error migrate & pnpm exec turbo run x",
          startCommand: "node --import ./scripts/unused.mjs server.mts",
        },
      },
    },
    NOTHING_LEFT_OUT,
  );
  assert.equal(short.length, 2, short.join("\n"));
  assert.match(
    short[0],
    /scripts\/unused\.mjs, which railway\/docs\.json \(deploy\.startCommand\) reads/,
  );
  assert.match(short[1], /scripts\/y\.mjs, which package\.json \(the migrate script\) reads/);

  // pnpm runs `pre<name>` and `post<name>` with `<name>`: all three are read.
  const hooked = judgeFixture(
    {
      ...tree,
      "railway/docs.json": {
        ...manifestWith([...ROOT_PATTERNS, "scripts/y.mjs"]),
        deploy: { preDeployCommand: "pnpm run --loglevel error hooked" },
      },
    },
    NOTHING_LEFT_OUT,
  );
  assert.equal(hooked.length, 2, hooked.join("\n"));
  assert.match(
    hooked[0],
    /scripts\/after\.mjs, which package\.json \(the posthooked script\) reads/,
  );
  assert.match(
    hooked[1],
    /scripts\/before\.mjs, which package\.json \(the prehooked script\) reads/,
  );
});

test("fixture: a script reached from a command is read in turn — what it imports is a read, to the end", () => {
  const tree = {
    ...BASE_TREE,
    ...ROOT_FILES,
    "package.json": { scripts: { x: "node scripts/y.mjs" } },
    "scripts/y.mjs": 'import { z } from "./lib/z.mjs";\nexport { z };\n',
    "scripts/lib/z.mjs": 'export { z } from "../deep/w.js";\n',
    "scripts/deep/w.ts": "export const z = 1;\n",
  };
  const findings = judgeFixture(
    { ...tree, "railway/docs.json": withPreDeploy([...ROOT_PATTERNS, "scripts/y.mjs"]) },
    NOTHING_LEFT_OUT,
  );
  assert.equal(findings.length, 2, findings.join("\n"));
  assert.match(findings[0], /scripts\/deep\/w\.ts, which scripts\/lib\/z\.mjs reads/);
  assert.match(findings[1], /scripts\/lib\/z\.mjs, which scripts\/y\.mjs reads/);

  assert.deepEqual(
    judgeFixture(
      { ...tree, "railway/docs.json": withPreDeploy([...ROOT_PATTERNS, "scripts/**"]) },
      NOTHING_LEFT_OUT,
    ),
    [],
  );

  // A `./` with nothing after it is a prefix being tested, not the script's directory.
  assert.deepEqual(
    judgeFixture(
      {
        ...tree,
        "scripts/y.mjs":
          'export const local = (path, name) => path.startsWith("./") || path === `./${name}.mjs`;\n',
        "railway/docs.json": withPreDeploy([...ROOT_PATTERNS, "scripts/y.mjs"]),
      },
      NOTHING_LEFT_OUT,
    ),
    [],
  );

  // A file reached that way of a kind with no reader is red even when it is watched.
  const shell = judgeFixture(
    {
      ...tree,
      "package.json": { scripts: { x: "sh scripts/run.sh" } },
      "scripts/run.sh": "node scripts/y.mjs\n",
      "railway/docs.json": withPreDeploy([...ROOT_PATTERNS, "scripts/run.sh"]),
    },
    NOTHING_LEFT_OUT,
  );
  assert.equal(shell.length, 1, shell.join("\n"));
  assert.match(
    shell[0],
    /^scripts\/run\.sh: read by package\.json \(the x script\), and a kind of file this test has no reader for/,
  );
});

test("fixture: a target only tests read is named, not watched — and the table is held from both sides", () => {
  const rows = [
    {
      target: "vitest.base.ts",
      readers: ["apps/docs/vitest.config.ts"],
      why: "the shared vitest settings",
    },
  ];
  const tree = {
    ...BASE_TREE,
    "apps/docs/vitest.config.ts": 'export { default } from "../../vitest.base.ts";\n',
    "vitest.base.ts": 'export { default } from "./scripts/vitest-shared.mjs";\n',
    "scripts/vitest-shared.mjs": "export default {};\n",
    "railway/docs.json": manifestWith(FULL_PATTERNS),
  };
  const options = { ...DOCS_ONLY, testsOnlyReads: rows };
  // Named: not a finding, and what the tests' file reads in turn is not followed.
  assert.deepEqual(judgeFixture(tree, options), []);

  const unnamed = judgeFixture(tree);
  assert.equal(unnamed.length, 2, unnamed.join("\n"));
  assert.match(unnamed[0], /scripts\/vitest-shared\.mjs, which vitest\.base\.ts reads/);
  assert.match(unnamed[1], /vitest\.base\.ts, which apps\/docs\/vitest\.config\.ts reads/);

  const newReader = judgeFixture(
    { ...tree, "apps/docs/next.config.mjs": 'export { default } from "../../vitest.base.ts";\n' },
    options,
  );
  assert.equal(newReader.length, 2, newReader.join("\n"));
  assert.match(newReader[0], /scripts\/vitest-shared\.mjs, which vitest\.base\.ts reads/);
  assert.match(
    newReader[1],
    /^railway\/docs\.json: no watch pattern matches vitest\.base\.ts, which apps\/docs\/next\.config\.mjs reads/,
  );
  assert.match(newReader[1], /if this one is a test's too, add it to the row$/);

  const { "apps/docs/vitest.config.ts": _reader, ...unread } = tree;
  const stale = judgeFixture(unread, options);
  assert.equal(stale.length, 1, stale.join("\n"));
  assert.match(
    stale[0],
    /^TESTS_ONLY_READS: no judged service reads vitest\.base\.ts any more — drop its row$/,
  );

  const watched = judgeFixture(
    { ...tree, "railway/docs.json": manifestWith([...FULL_PATTERNS, "vitest.base.ts"]) },
    options,
  );
  assert.equal(watched.length, 1, watched.join("\n"));
  assert.match(
    watched[0],
    /^railway\/docs\.json: matches vitest\.base\.ts, which this test names as read by tests only/,
  );
});

test("fixture: a judged manifest owes the root files the build's tools read, except the ones its row leaves out", () => {
  const tree = { ...BASE_TREE, ...ROOT_FILES, "package.json": '{ "name": "root" }\n' };
  // The docs row leaves two out: a list without them is clean, one with them red.
  assert.deepEqual(judgeFixture({ ...tree, "railway/docs.json": manifestWith(FULL_PATTERNS) }), []);
  const withRoot = judgeFixture({ ...tree, "railway/docs.json": manifestWith(ROOT_PATTERNS) });
  assert.equal(withRoot.length, 2, withRoot.join("\n"));
  assert.match(
    withRoot[0],
    /^railway\/docs\.json: matches the root package\.json, which the docs lists leave out on purpose/,
  );
  assert.match(withRoot[1], /matches the root pnpm-workspace\.yaml/);

  assert.deepEqual(
    judgeFixture({ ...tree, "railway/docs.json": manifestWith(ROOT_PATTERNS) }, NOTHING_LEFT_OUT),
    [],
  );
  for (const file of TOOL_READ_ROOT_FILES) {
    const pattern = file === "package.json" ? "/package.json" : file;
    const findings = judgeFixture(
      {
        ...tree,
        "railway/docs.json": manifestWith(ROOT_PATTERNS.filter((p) => p !== pattern)),
      },
      NOTHING_LEFT_OUT,
    );
    assert.equal(findings.length, 1, `${file}: ${findings.join("\n")}`);
    assert.ok(
      findings[0].startsWith(
        `railway/docs.json: no watch pattern matches the root ${file}, which the image's install and build read`,
      ),
      findings[0],
    );
  }

  // A bare `package.json` matches at every depth; the leading slash names the root's alone.
  withRepo({ ...tree, "railway/docs.json": manifestWith(ROOT_PATTERNS) }, (root) => {
    const matched = (pattern) => lines(git(root, ["ls-files", "-z", "-c", "-i", "-x", pattern]));
    assert.deepEqual(matched("/package.json"), ["package.json"]);
    assert.deepEqual(matched("package.json"), ["apps/docs/package.json", "package.json"]);
  });
});

test("fixture: a tracked file missing from the working tree is a finding, not a crash", () => {
  const findings = withRepo(
    {
      ...BASE_TREE,
      "apps/docs/scripts/gone.mjs": "export {};\n",
      "railway/docs.json": manifestWith(FULL_PATTERNS),
    },
    (root) => {
      rmSync(join(root, "apps/docs/scripts/gone.mjs"));
      return judgeWatchPatterns(root, DOCS_ONLY);
    },
  );
  assert.equal(findings.length, 1, findings.join("\n"));
  assert.match(
    findings[0],
    /^apps\/docs\/scripts\/gone\.mjs: .*not readable in the working tree: ENOENT/,
  );
});

// --- the real tree -----------------------------------------------------------

/** The real tree's context, derived once and shared: no test here writes to the real tree. */
let realContext;
const real = () => {
  realContext ??= contextFor(REPO_ROOT);
  return realContext;
};
const realManifest = (manifest) => JSON.parse(readFileSync(join(REPO_ROOT, manifest), "utf8"));

test("the repo's eight manifests cover everything their services read", () => {
  assert.deepEqual(judgeWatchPatterns(REPO_ROOT, { context: real() }), []);
});

test("the real services are seen reading what they read: every manifest derives reads, and a chain, a Dockerfile, a root script and a manifest command each reach theirs", () => {
  // The clean verdict above is only worth what the derivation finds: an empty
  // set of reads would pass it too.
  const reads = {};
  for (const service of SERVICES) {
    for (const manifest of service.manifests) {
      const config = realManifest(manifest);
      reads[manifest] = manifestReads(real(), service, manifest, config, TESTS_ONLY_READS).reads;
      assert.ok(reads[manifest].size > 0, `${manifest} derives no read`);
    }
  }
  const readers = (manifest, target) => [...(reads[manifest].get(target) ?? [])];
  // A script can read an input outside its package.
  assert.ok(readers("railway/docs.json", "packages/schema/contracts").length > 0);
  // A Dockerfile's COPY, a root script a command runs, and the manifest's own command.
  assert.ok(
    readers("railway/web.json", "scripts/ee-peer-build-filters.mjs").includes("docker/Dockerfile"),
  );
  assert.ok(readers("railway/backend.json", "scripts/db-migrate.mjs").length > 0);
  assert.ok(
    readers("railway/backend.json", "package.json").includes(
      "railway/backend.json (deploy.preDeployCommand)",
    ),
  );
});

test("the real services' packages: docs is its app alone, web and backend reach packages/ through workspace: dependencies", () => {
  const dirsOf = (appDir) => [...closureOf(real(), appDir).dirs.keys()];
  assert.deepEqual(dirsOf("apps/docs"), ["apps/docs"]);
  for (const appDir of ["apps/web", "apps/backend"]) {
    const [app, ...packages] = dirsOf(appDir);
    assert.equal(app, appDir);
    assert.ok(packages.length >= 10, `${appDir}: ${packages.join(", ")}`);
    for (const dir of packages) assert.match(dir, /^packages\/[^/]+$/);
    assert.ok(packages.includes("packages/db"), appDir);
  }
});

test("the closed tables are what they say: four tool-read root files, each tracked, and every reader a tests-only row lists reads it today", () => {
  assert.deepEqual(TOOL_READ_ROOT_FILES, [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "turbo.json",
  ]);
  const { tree } = real();
  for (const file of TOOL_READ_ROOT_FILES) {
    assert.ok(tree.fileSet.has(file), `${file} is not a tracked file at the repository root`);
  }
  // Every reader a row lists is a reader today: a list cannot keep a name nothing answers to.
  const reading = new Map();
  for (const service of SERVICES) {
    const [manifest] = service.manifests;
    const derived = manifestReads(
      real(),
      service,
      manifest,
      realManifest(manifest),
      TESTS_ONLY_READS,
    );
    for (const [target, by] of derived.reads) {
      for (const reader of by) noteInto(reading)(target, reader);
    }
  }
  for (const row of TESTS_ONLY_READS) {
    if (!Array.isArray(row.readers)) continue;
    assert.deepEqual([...(reading.get(row.target) ?? [])].sort(), row.readers, row.target);
  }
});
