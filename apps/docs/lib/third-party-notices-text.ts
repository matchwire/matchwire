import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * The text a browser build publishes about the third-party code it carries
 * (docs/decisions/0276): the licence and notice files of every installed
 * package that put a file into the build, byte for byte.
 *
 * The caller names the files the build took its code from. A file under a
 * `node_modules` directory belongs to the installed package it lies in; the
 * text holds every licence and notice file found from that file's directory
 * up to the package's own, so a copy of other code kept inside a package
 * brings the texts kept beside it. A package of the `@matchwire` scope and a
 * file outside every `node_modules` directory are this repository's own and
 * add nothing.
 *
 * Nothing is guessed. A package that ships no licence file takes its text
 * from the app's `third-party-notices/supplements.json`, which names the
 * package, its declared licence, a text file beside it and the address that
 * text was copied from. A package with neither stops the build, as does a
 * supplement whose licence differs from the installed manifest's, or a file
 * that lies in no readable package.
 *
 * One text is added that no package ships. A package that declares a licence
 * of `LICENCE_TEXTS` and ships only a notice that points to it gets the text
 * of that licence after its own, from the file the app keeps beside
 * `supplements.json`. That text is the licence publisher's and names no
 * copyright holder, so nothing about the package is written. A build with a
 * package that declares such a licence stops when the kept file is missing
 * or lacks the two lines its terms lie between.
 *
 * This file imports Node alone. The docs app depends on no workspace package,
 * so `apps/docs/lib/third-party-notices-text.ts` is a copy of it, held byte
 * for byte by `apps/docs/scripts/third-party-notices.test.mts`.
 */

/** The name both builds publish the text under, at the root of what they serve. */
export const THIRD_PARTY_NOTICES_FILE = "third-party-notices.txt";

/** The scope of this repository's own packages. */
const OWN_SCOPE = "@matchwire/";

/** The file names that hold a licence, in any case and under any suffix: `LICENSE`, `license.md`, `LICENCE-MIT`, `COPYING.txt`. */
const LICENCE_NAME = /^(?:licen[cs]e|copying)(?:[-._].*)?$/i;

/** The file names that hold notices to pass on beside the licence. */
const NOTICE_NAME = /^(?:notice|third-party-notices)(?:[-._].*)?$/i;

/** A source or data file that only happens to begin with one of those words. */
const CODE_NAME = /\.(?:[cm]?[jt]sx?|json|map)$/i;

/**
 * The licences whose text the build adds to a section that declares one and
 * holds only a notice of it. `file` is kept beside the supplements, unchanged
 * from `source`, the address its publisher serves it at. The terms run from
 * the line `first` to the line `last`.
 */
const LICENCE_TEXTS = [
  {
    identifier: "Apache-2.0",
    file: "Apache-2.0.txt",
    source: "https://www.apache.org/licenses/LICENSE-2.0.txt",
    first: "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION",
    last: "END OF TERMS AND CONDITIONS",
  },
] as const;

type LicenceText = (typeof LICENCE_TEXTS)[number];

export interface ThirdPartyNoticesInput {
  /** Absolute paths of the files the build took its code from. */
  files: Iterable<string>;
  /** The app's `third-party-notices/supplements.json`; the texts it names lie beside it. */
  supplementsFile: string;
}

interface Supplement {
  package: string;
  license: string;
  file: string;
  source: string;
}

interface Section {
  name: string;
  version: string;
  license: string | undefined;
  /** Collected texts by their path below the package, `/`-separated. */
  texts: Map<string, string>;
}

/** A text with each run of whitespace as one space, so two layouts of the same words compare equal. */
const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();

/** Whether a manifest's licence names `identifier`, alone or inside an expression such as `(MIT OR Apache-2.0)`. */
function declares(license: string | undefined, identifier: string): boolean {
  const wanted = identifier.toLowerCase();
  return (license?.match(/[a-z0-9.-]+/gi) ?? []).some((name) => name.toLowerCase() === wanted);
}

function stop(detail: string): never {
  throw new Error(`third-party notices: ${detail}`);
}

/** A file's text, refused when its bytes are not the UTF-8 the text is written back as. */
function exactText(file: string): string {
  const bytes = readFileSync(file);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    stop(`${file} is not UTF-8, so its bytes cannot be carried into the text`);
  }
  return text;
}

/** The directory of the installed package `file` lies in, or `undefined` for a file under no `node_modules`. */
function packageDirectoryOf(file: string): string | undefined {
  const parts = file.split(sep);
  const at = parts.lastIndexOf("node_modules");
  if (at === -1) return undefined;
  const first = parts[at + 1];
  const length = first?.startsWith("@") ? 2 : 1;
  if (first === undefined || first === "" || parts.length <= at + 1 + length) {
    stop(`${file} lies under node_modules and in no package`);
  }
  return parts.slice(0, at + 1 + length).join(sep);
}

function readManifest(directory: string, file: string) {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  } catch {
    stop(`${file} lies in ${directory}, which has no readable package.json`);
  }
  const { name, version, license } = (manifest ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || name === "" || typeof version !== "string" || version === "") {
    stop(`${join(directory, "package.json")} states no name and version`);
  }
  return {
    name,
    version,
    license: typeof license === "string" ? license : undefined,
  };
}

function readSupplements(supplementsFile: string): Supplement[] {
  let read: unknown;
  try {
    read = JSON.parse(readFileSync(supplementsFile, "utf8"));
  } catch {
    stop(`${supplementsFile} does not read as JSON`);
  }
  if (!Array.isArray(read)) stop(`${supplementsFile} is not a list`);
  return read.map((entry: unknown, index) => {
    const fields = (entry ?? {}) as Record<string, unknown>;
    for (const key of ["package", "license", "file", "source"]) {
      if (typeof fields[key] !== "string" || fields[key] === "") {
        stop(`${supplementsFile} entry ${index} has no \`${key}\``);
      }
    }
    const supplement = fields as unknown as Supplement;
    if (basename(supplement.file) !== supplement.file) {
      stop(`${supplementsFile} entry ${index} names a file that is not beside it`);
    }
    return supplement;
  });
}

/** The licence and notice files of one directory, by name. */
function noticeFilesIn(directory: string): string[] {
  return readdirSync(directory)
    .filter((name) => (LICENCE_NAME.test(name) || NOTICE_NAME.test(name)) && !CODE_NAME.test(name))
    .filter((name) => statSync(join(directory, name)).isFile())
    .sort();
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The notice text for a build that took its code from `files`. The same files
 * give the same text: it holds no date and no path above a package.
 */
export function thirdPartyNoticesText({ files, supplementsFile }: ThirdPartyNoticesInput): string {
  const supplements = readSupplements(supplementsFile);
  const sections = new Map<string, Section>();
  const walked = new Set<string>();

  for (const file of new Set(files)) {
    if (!isAbsolute(file)) stop(`${file} is not an absolute path`);
    const directory = packageDirectoryOf(file);
    if (directory === undefined) continue;
    const manifest = readManifest(directory, file);
    if (manifest.name.startsWith(OWN_SCOPE)) continue;

    const key = `${manifest.name}@${manifest.version}`;
    const section = sections.get(key) ?? {
      ...manifest,
      texts: new Map<string, string>(),
    };
    sections.set(key, section);

    // From the file's directory up to the package's own. A file named for a
    // package alone (its manifest) starts at the package directory.
    let at = existsSync(file) && statSync(file).isDirectory() ? file : dirname(file);
    if (relative(directory, at).startsWith("..")) stop(`${file} lies outside ${directory}`);
    for (;;) {
      if (!walked.has(at)) {
        walked.add(at);
        for (const name of existsSync(at) ? noticeFilesIn(at) : []) {
          const path = relative(directory, join(at, name)).split(sep).join("/");
          const text = exactText(join(at, name));
          const held = section.texts.get(path);
          if (held !== undefined && held !== text) {
            stop(`${key} is installed twice with a different ${path}`);
          }
          section.texts.set(path, text);
        }
      }
      if (at === directory) break;
      at = dirname(at);
    }

    // A package whose own directory holds no licence takes the supplement.
    const hasLicence = [...section.texts.keys()].some(
      (path) => !path.includes("/") && LICENCE_NAME.test(path),
    );
    if (hasLicence || section.texts.has("")) continue;
    const supplement = supplements.find((entry) => entry.package === manifest.name);
    if (supplement === undefined) {
      stop(
        `${key} ships no licence file and ${supplementsFile} names no text for it. ` +
          "Copy the licence from the package's upstream repository at the installed version, " +
          "put it beside that file and add an entry",
      );
    }
    if (supplement.license !== manifest.license) {
      stop(
        `${key} declares the licence ${manifest.license ?? "(none)"}, and its supplement in ` +
          `${supplementsFile} is for ${supplement.license}. Copy the text again from upstream`,
      );
    }
    const text = exactText(resolve(dirname(supplementsFile), supplement.file));
    section.texts.set("", `[${supplement.file}, copied from ${supplement.source}]\n\n${text}`);
  }

  // A section that declares a licence of LICENCE_TEXTS and holds none of its
  // terms gets the kept text after its own. The terms are read from the kept
  // file, so a build with a section that declares the licence needs the file.
  const added = new Map<Section, { licence: LicenceText; text: string }[]>();
  const kept = new Map<LicenceText, { text: string; terms: string | undefined }>();
  for (const section of sections.values()) {
    for (const licence of LICENCE_TEXTS) {
      if (!declares(section.license, licence.identifier)) continue;
      const file = resolve(dirname(supplementsFile), licence.file);
      const needed =
        `${section.name}@${section.version} declares the licence ${licence.identifier}, ` +
        `so the build reads the terms of that licence from ${file}`;
      let read = kept.get(licence);
      if (read === undefined) {
        if (!existsSync(file)) {
          stop(`${needed}, which is missing. Copy it unchanged from ${licence.source}`);
        }
        const text = exactText(file);
        const lines = text.split("\n").map((line) => line.trim());
        const from = lines.indexOf(licence.first);
        const to = lines.indexOf(licence.last, from + 1);
        read = {
          text,
          terms:
            from === -1 || to === -1 ? undefined : collapsed(lines.slice(from, to + 1).join("\n")),
        };
        kept.set(licence, read);
      }
      const { text, terms } = read;
      if (terms === undefined) {
        stop(
          `${needed}, which lacks the line "${licence.first}" or, after it, the line ` +
            `"${licence.last}". Copy it again from ${licence.source}`,
        );
      }
      if ([...section.texts.values()].some((own) => collapsed(own).includes(terms))) continue;
      added.set(section, [...(added.get(section) ?? []), { licence, text }]);
    }
  }

  const rule = "=".repeat(78);
  const parts = [
    "Third-party notices",
    "",
    "This file holds the licence and notice texts of the third-party code that",
    "this build delivers to a browser. Each section names one package, its",
    "version and the licence its manifest declares, followed by the texts that",
    "the package ships, unchanged. A text marked as copied from an address is",
    "one the package itself leaves out. It comes from the package's own source",
    "repository. The one exception is the text of a licence that a package",
    "declares and ships only a notice of: it follows the package's own texts and",
    "comes from the address at which the publisher of the licence serves it.",
    "",
  ];
  const ordered = [...sections.values()].sort(
    (a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.version, b.version),
  );
  for (const section of ordered) {
    parts.push(rule, `${section.name} ${section.version}`);
    parts.push(`Declared licence: ${section.license ?? "(none declared)"}`, rule, "");
    for (const path of [...section.texts.keys()].sort(byCodeUnit)) {
      const text = section.texts.get(path) as string;
      if (path !== "") parts.push(`---- ${path} ----`, "");
      parts.push(text.endsWith("\n") ? text : `${text}\n`);
    }
    for (const { licence, text } of added.get(section) ?? []) {
      parts.push(`[${licence.file}, copied from ${licence.source}]`, "");
      parts.push(text.endsWith("\n") ? text : `${text}\n`);
    }
  }
  return parts.join("\n");
}

/** One string of an at-rule's prelude, or `undefined` when it holds none. */
function firstString(prelude: string): string | undefined {
  const quoted = /^\s*(?:url\(\s*)?(?:"([^"]*)"|'([^']*)')/.exec(prelude);
  return quoted === null ? undefined : (quoted[1] ?? quoted[2]);
}

/**
 * The files a stylesheet takes in beside its own rules, for a build to add to
 * the files it took its code from: a bundler's module list names no
 * stylesheet a CSS tool inlined. For `@import`, `@plugin` and `@config`:
 *
 * - a bare name (`@import "tailwindcss"`) gives the manifest of that package,
 *   found from the stylesheet's directory upwards, and when the name goes on
 *   to a stylesheet inside the package (`"pkg/css/preset.css"`) that
 *   stylesheet is read the same way. A name the package maps to a stylesheet
 *   through its `exports` (`"pkg"`, `"pkg/theme"`) gives the manifest alone;
 * - a relative path gives the file it names, which must exist, and an
 *   imported one is read the same way.
 *
 * The stylesheet is read by its grammar: comments and strings are stepped
 * over, the three names are matched in any case, and one whose prelude holds
 * no quoted name is refused. A script that `@plugin` or `@config` names is
 * recorded and not read, so a package that script imports is the caller's to
 * add.
 */
export function stylesheetPackageFiles(cssFile: string, seen = new Set<string>()): string[] {
  if (seen.has(cssFile)) return [];
  seen.add(cssFile);
  const css = readFileSync(cssFile, "utf8");
  const found: string[] = [];
  for (let at = 0; at < css.length; at += 1) {
    const char = css[at];
    if (char === "/" && css[at + 1] === "*") {
      const end = css.indexOf("*/", at + 2);
      if (end === -1) stop(`${cssFile} ends inside a comment`);
      at = end + 1;
    } else if (char === '"' || char === "'") {
      at += 1;
      while (at < css.length && css[at] !== char) at += css[at] === "\\" ? 2 : 1;
      if (at >= css.length) stop(`${cssFile} ends inside a string`);
    } else if (char === "@") {
      const rule = /^@(import|plugin|config)(?![\w-])/i.exec(css.slice(at, at + 8));
      if (rule === null) continue;
      const kind = (rule[1] as string).toLowerCase();
      const specifier = firstString(css.slice(at + rule[0].length));
      if (specifier === undefined) {
        stop(`${cssFile} has an @${kind} that names nothing in quotes`);
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(specifier) || specifier.startsWith("//")) continue;
      const relative = specifier.startsWith(".") || specifier.startsWith("/");
      let target: string;
      if (relative) {
        target = resolve(dirname(cssFile), specifier);
        if (!existsSync(target))
          stop(`${cssFile} has an @${kind} of ${specifier}, which is no file`);
        found.push(target);
      } else {
        const parts = specifier.split("/");
        const length = specifier.startsWith("@") ? 2 : 1;
        const manifest = installedManifest(parts.slice(0, length).join("/"), dirname(cssFile));
        found.push(manifest);
        target = join(dirname(manifest), ...parts.slice(length));
      }
      const isStylesheet = relative || (target.endsWith(".css") && existsSync(target));
      if (kind === "import" && isStylesheet && statSync(target).isFile()) {
        found.push(...stylesheetPackageFiles(target, seen));
      }
    }
  }
  return found;
}

/** The manifest of the package `name` as a file in the directory `from` would resolve it, by its real path. */
export function installedManifest(name: string, from: string): string {
  for (let directory = from; ; directory = dirname(directory)) {
    const manifest = join(directory, "node_modules", name, "package.json");
    if (existsSync(manifest)) return realpathSync(manifest);
    if (dirname(directory) === directory) {
      stop(`${from} takes in the package ${name}, which is not installed`);
    }
  }
}
