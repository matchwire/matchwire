import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  installedManifest,
  stylesheetPackageFiles,
  THIRD_PARTY_NOTICES_FILE,
  thirdPartyNoticesText,
} from "./third-party-notices-text";

/**
 * The notice text, over package trees written under a directory of this
 * file's own. Every path a case reads lies below it.
 */
const parent = realpathSync(mkdtempSync(join(tmpdir(), "mw-third-party-notices-text-")));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

let trees = 0;
/** A fresh tree holding `files` (path below it → content), and its path. */
function tree(files: Record<string, string>): string {
  trees += 1;
  const root = join(parent, `tree-${trees}`);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const manifest = (name: string, version: string, license?: string) =>
  JSON.stringify({
    name,
    version,
    ...(license === undefined ? {} : { license }),
  });

const NO_SUPPLEMENTS = { "app/third-party-notices/supplements.json": "[]" };
const supplementsFile = (root: string) => join(root, "app/third-party-notices/supplements.json");

const HEADER = [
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
  "",
].join("\n");
const RULE = "=".repeat(78);

describe("the notice text of a build", () => {
  it("is published under one name", () => {
    expect(THIRD_PARTY_NOTICES_FILE).toBe("third-party-notices.txt");
  });

  it("holds, per package and in order, every licence and notice file from a shipped file up to its package, byte for byte", () => {
    const root = tree({
      ...NO_SUPPLEMENTS,
      // Installed twice under one name: the sections are ordered by version.
      "node_modules/.pnpm/zeta@2.0.0/node_modules/zeta/package.json": manifest(
        "zeta",
        "2.0.0",
        "ISC",
      ),
      "node_modules/.pnpm/zeta@2.0.0/node_modules/zeta/LICENSE": "ISC two\n",
      "node_modules/.pnpm/zeta@2.0.0/node_modules/zeta/index.js": "",
      "node_modules/.pnpm/zeta@10.0.0/node_modules/zeta/package.json": manifest(
        "zeta",
        "10.0.0",
        "ISC",
      ),
      "node_modules/.pnpm/zeta@10.0.0/node_modules/zeta/license.md": "ISC ten, no last newline",
      "node_modules/.pnpm/zeta@10.0.0/node_modules/zeta/index.js": "",
      // A scoped package that keeps a copy of other code, and its texts, inside.
      "node_modules/@scope/host/package.json": manifest("@scope/host", "1.2.3", "BSD-3-Clause"),
      "node_modules/@scope/host/LICENSE": "Host text\r\n\ttabbed © line\n",
      "node_modules/@scope/host/NOTICE": "Host notice\n",
      "node_modules/@scope/host/dist/main.js": "",
      "node_modules/@scope/host/dist/vendor/inner/LICENCE.txt": "Inner licence\n",
      "node_modules/@scope/host/dist/vendor/inner/THIRD-PARTY-NOTICES.md": "Inner notices\n",
      "node_modules/@scope/host/dist/vendor/inner/COPYING": "Inner copying\n",
      "node_modules/@scope/host/dist/vendor/inner/lib/deep/code.js": "",
      // Beside a file the build did not take: left out.
      "node_modules/@scope/host/dist/vendor/unused/LICENSE": "Unused licence\n",
      "node_modules/@scope/host/dist/vendor/unused/code.js": "",
      // Names that only begin like a licence or a notice.
      "node_modules/@scope/host/dist/license.js": "export {};\n",
      "node_modules/@scope/host/dist/notice.json": "{}\n",
      "node_modules/@scope/host/dist/NOTICE/x.txt": "a directory\n",
    });
    const text = thirdPartyNoticesText({
      files: [
        join(root, "node_modules/.pnpm/zeta@2.0.0/node_modules/zeta/index.js"),
        join(root, "node_modules/.pnpm/zeta@10.0.0/node_modules/zeta/index.js"),
        join(root, "node_modules/@scope/host/dist/vendor/inner/lib/deep/code.js"),
        join(root, "node_modules/@scope/host/dist/main.js"),
        // Named twice: one section.
        join(root, "node_modules/@scope/host/dist/main.js"),
      ],
      supplementsFile: supplementsFile(root),
    });
    expect(text).toBe(
      [
        `${HEADER}${RULE}`,
        "@scope/host 1.2.3",
        "Declared licence: BSD-3-Clause",
        RULE,
        "",
        "---- LICENSE ----",
        "",
        "Host text\r\n\ttabbed © line\n",
        "---- NOTICE ----",
        "",
        "Host notice\n",
        "---- dist/vendor/inner/COPYING ----",
        "",
        "Inner copying\n",
        "---- dist/vendor/inner/LICENCE.txt ----",
        "",
        "Inner licence\n",
        "---- dist/vendor/inner/THIRD-PARTY-NOTICES.md ----",
        "",
        "Inner notices\n",
        RULE,
        "zeta 10.0.0",
        "Declared licence: ISC",
        RULE,
        "",
        "---- license.md ----",
        "",
        "ISC ten, no last newline\n",
        RULE,
        "zeta 2.0.0",
        "Declared licence: ISC",
        RULE,
        "",
        "---- LICENSE ----",
        "",
        "ISC two\n",
      ].join("\n"),
    );
    // No path above a package, so two machines write the same bytes.
    expect(text).not.toContain(parent);
  });

  it("adds nothing for this repository's own code: a file outside node_modules, and a package of the @matchwire scope", () => {
    const root = tree({
      ...NO_SUPPLEMENTS,
      "apps/web/app/root.tsx": "",
      "packages/schema/dist/index.js": "",
      // Neither has a licence file; neither is asked for one.
      "node_modules/@matchwire/ee/package.json": manifest("@matchwire/ee", "1.0.0"),
      "node_modules/@matchwire/ee/web/index.mjs": "",
    });
    expect(
      thirdPartyNoticesText({
        files: [
          join(root, "apps/web/app/root.tsx"),
          join(root, "packages/schema/dist/index.js"),
          join(root, "node_modules/@matchwire/ee/web/index.mjs"),
        ],
        supplementsFile: supplementsFile(root),
      }),
    ).toBe(HEADER.slice(0, -1));
  });

  it("takes a package named by its manifest alone, as a stylesheet's import is", () => {
    const root = tree({
      ...NO_SUPPLEMENTS,
      "node_modules/styles/package.json": manifest("styles", "4.0.0", "MIT"),
      "node_modules/styles/LICENSE": "MIT styles\n",
    });
    expect(
      thirdPartyNoticesText({
        files: [join(root, "node_modules/styles/package.json")],
        supplementsFile: supplementsFile(root),
      }),
    ).toContain("styles 4.0.0\nDeclared licence: MIT\n");
  });

  const BARE = {
    "node_modules/bare/package.json": manifest("bare", "2.3.8", "MIT"),
    "node_modules/bare/README.md": "# License\n\nMIT\n",
    "node_modules/bare/dist/index.js": "",
    // A notice, or a licence kept deeper, does not stand in for the package's own.
    "node_modules/bare/NOTICE": "Bare notice\n",
    "node_modules/bare/dist/LICENSE": "Someone else's\n",
  };
  const bareFile = (root: string) => join(root, "node_modules/bare/dist/index.js");

  it("gives a package that ships no licence file the supplement named for it, with where it was copied from", () => {
    const root = tree({
      ...BARE,
      "app/third-party-notices/supplements.json": JSON.stringify([
        {
          package: "bare",
          license: "MIT",
          file: "bare-MIT.txt",
          source: "https://example.test/bare/LICENSE",
        },
      ]),
      "app/third-party-notices/bare-MIT.txt": "MIT License\n\nCopyright (c) Bare\n",
    });
    const text = thirdPartyNoticesText({
      files: [bareFile(root)],
      supplementsFile: supplementsFile(root),
    });
    expect(text.slice(HEADER.length)).toBe(
      [
        RULE,
        "bare 2.3.8",
        "Declared licence: MIT",
        RULE,
        "",
        "[bare-MIT.txt, copied from https://example.test/bare/LICENSE]\n\nMIT License\n\nCopyright (c) Bare\n",
        "---- NOTICE ----",
        "",
        "Bare notice\n",
        "---- dist/LICENSE ----",
        "",
        "Someone else's\n",
      ].join("\n"),
    );
  });

  it("stops when one version of a package is installed twice with different texts", () => {
    const root = tree({
      ...NO_SUPPLEMENTS,
      "node_modules/.pnpm/twin@1.0.0_a/node_modules/twin/package.json": manifest(
        "twin",
        "1.0.0",
        "MIT",
      ),
      "node_modules/.pnpm/twin@1.0.0_a/node_modules/twin/LICENSE": "One\n",
      "node_modules/.pnpm/twin@1.0.0_a/node_modules/twin/index.js": "",
      "node_modules/.pnpm/twin@1.0.0_b/node_modules/twin/package.json": manifest(
        "twin",
        "1.0.0",
        "MIT",
      ),
      "node_modules/.pnpm/twin@1.0.0_b/node_modules/twin/LICENSE": "Another\n",
      "node_modules/.pnpm/twin@1.0.0_b/node_modules/twin/index.js": "",
    });
    expect(() =>
      thirdPartyNoticesText({
        files: ["a", "b"].map((copy) =>
          join(root, `node_modules/.pnpm/twin@1.0.0_${copy}/node_modules/twin/index.js`),
        ),
        supplementsFile: supplementsFile(root),
      }),
    ).toThrow("twin@1.0.0 is installed twice with a different LICENSE");
  });

  it("stops, naming the package, when it ships no licence file and no supplement names it", () => {
    const root = tree({ ...BARE, ...NO_SUPPLEMENTS });
    expect(() =>
      thirdPartyNoticesText({
        files: [bareFile(root)],
        supplementsFile: supplementsFile(root),
      }),
    ).toThrow("third-party notices: bare@2.3.8 ships no licence file and");
  });

  it("stops when the supplement is for another licence than the installed manifest declares", () => {
    const root = tree({
      ...BARE,
      "app/third-party-notices/supplements.json": JSON.stringify([
        {
          package: "bare",
          license: "ISC",
          file: "bare.txt",
          source: "https://example.test/x",
        },
      ]),
      "app/third-party-notices/bare.txt": "ISC\n",
    });
    expect(() =>
      thirdPartyNoticesText({
        files: [bareFile(root)],
        supplementsFile: supplementsFile(root),
      }),
    ).toThrow("bare@2.3.8 declares the licence MIT, and its supplement in");
  });

  it("stops on a file under node_modules that lies in no readable package", () => {
    const root = tree({
      ...NO_SUPPLEMENTS,
      "node_modules/unnamed/index.js": "",
      "node_modules/half/package.json": JSON.stringify({ name: "half" }),
      "node_modules/half/index.js": "",
      "node_modules/loose.js": "",
    });
    const text = (file: string) => () =>
      thirdPartyNoticesText({
        files: [join(root, file)],
        supplementsFile: supplementsFile(root),
      });
    expect(text("node_modules/unnamed/index.js")).toThrow("which has no readable package.json");
    expect(text("node_modules/half/index.js")).toThrow("states no name and version");
    expect(text("node_modules/loose.js")).toThrow("lies under node_modules and in no package");
    expect(() =>
      thirdPartyNoticesText({
        files: ["relative.js"],
        supplementsFile: supplementsFile(root),
      }),
    ).toThrow("relative.js is not an absolute path");
  });

  it("stops on a supplements file it cannot hold to its shape, and on a text that is not UTF-8", () => {
    const text = (supplements: string, files: Record<string, string> = {}) => {
      const root = tree({
        ...BARE,
        ...files,
        "app/third-party-notices/supplements.json": supplements,
      });
      return () =>
        thirdPartyNoticesText({
          files: [bareFile(root)],
          supplementsFile: supplementsFile(root),
        });
    };
    expect(text("{")).toThrow("does not read as JSON");
    expect(text("{}")).toThrow("is not a list");
    expect(text(JSON.stringify([{ package: "bare", license: "MIT", file: "x.txt" }]))).toThrow(
      "entry 0 has no `source`",
    );
    expect(
      text(JSON.stringify([{ package: "bare", license: "MIT", file: "../x.txt", source: "s" }])),
    ).toThrow("entry 0 names a file that is not beside it");

    const root = tree({
      ...NO_SUPPLEMENTS,
      "node_modules/latin/package.json": manifest("latin", "1.0.0", "MIT"),
      "node_modules/latin/index.js": "",
    });
    writeFileSync(join(root, "node_modules/latin/LICENSE"), Buffer.from([0x43, 0xa9, 0x0a]));
    expect(() =>
      thirdPartyNoticesText({
        files: [join(root, "node_modules/latin/index.js")],
        supplementsFile: supplementsFile(root),
      }),
    ).toThrow("is not UTF-8");
  });
});

describe("the text of a licence that a package declares and ships only a notice of", () => {
  const ADDRESS = "https://www.apache.org/licenses/LICENSE-2.0.txt";
  const FIRST = "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION";
  const LAST = "END OF TERMS AND CONDITIONS";
  // The shape of the published text: lines before the terms, the terms between
  // their two lines, and an appendix after them.
  const KEPT = [
    "",
    "                              A Licence",
    "",
    `   ${FIRST}`,
    "",
    "   1. Definitions.",
    "",
    '      "Work" shall mean the work of authorship, whether in Source or',
    "      Object form.",
    "",
    `   ${LAST}`,
    "",
    "   APPENDIX: How to apply the licence.",
    "",
  ].join("\n");
  const SHORT_NOTICE =
    "Copyright 2026 Someone\n\nLicensed under the Apache License, Version 2.0.\n" +
    "You may obtain a copy at http://www.apache.org/licenses/LICENSE-2.0\n";
  const MARK = `[Apache-2.0.txt, copied from ${ADDRESS}]`;
  const KEPT_FILE = "app/third-party-notices/Apache-2.0.txt";

  /** The text of one package `pointer` built from `files`, after the opening lines. */
  const sections = (files: Record<string, string>) => {
    const root = tree({ ...NO_SUPPLEMENTS, ...files });
    return thirdPartyNoticesText({
      files: [join(root, "node_modules/pointer/index.js")],
      supplementsFile: supplementsFile(root),
    }).slice(HEADER.length);
  };
  const pointer = (license: string | undefined, files: Record<string, string>) => ({
    "node_modules/pointer/package.json": manifest("pointer", "4.0.4", license),
    "node_modules/pointer/index.js": "",
    ...files,
  });
  const heading = (license: string) => [
    RULE,
    "pointer 4.0.4",
    `Declared licence: ${license}`,
    RULE,
  ];

  it("follows the package's own file, which is unchanged, and is the kept file byte for byte", () => {
    const text = sections({
      ...pointer("Apache-2.0", {
        "node_modules/pointer/LICENSE.md": SHORT_NOTICE,
        "node_modules/pointer/NOTICE": "Pointer notice\n",
      }),
      [KEPT_FILE]: KEPT,
    });
    expect(text).toBe(
      [
        ...heading("Apache-2.0"),
        "",
        "---- LICENSE.md ----",
        "",
        SHORT_NOTICE,
        "---- NOTICE ----",
        "",
        "Pointer notice\n",
        MARK,
        "",
        KEPT,
      ].join("\n"),
    );
    expect(text).not.toContain(parent);
  });

  it("is not added to a package that ships the terms, whatever their line breaks and indentation", () => {
    const shipped = `Apache License\r\n\r\n${FIRST}\r\n1. Definitions. "Work" shall mean the work of\r\n\t authorship, whether in Source or Object form.\r\n${LAST}\r\n`;
    const text = sections({
      ...pointer("Apache-2.0", { "node_modules/pointer/LICENSE": shipped }),
      [KEPT_FILE]: KEPT,
    });
    expect(text).toBe([...heading("Apache-2.0"), "", "---- LICENSE ----", "", shipped].join("\n"));
  });

  it("is added to a text that holds the two lines and other words between them", () => {
    const text = sections({
      ...pointer("Apache-2.0", {
        "node_modules/pointer/LICENSE": `${FIRST}\nSee the address.\n${LAST}\n`,
      }),
      [KEPT_FILE]: KEPT,
    });
    expect(text.endsWith(`${MARK}\n\n${KEPT}`)).toBe(true);
  });

  it("follows a supplement that is only the short notice", () => {
    const root = tree({
      ...pointer("Apache-2.0", {}),
      "app/third-party-notices/supplements.json": JSON.stringify([
        {
          package: "pointer",
          license: "Apache-2.0",
          file: "pointer-Apache-2.0.txt",
          source: "https://example.test/pointer/LICENSE.md",
        },
      ]),
      "app/third-party-notices/pointer-Apache-2.0.txt": SHORT_NOTICE,
      [KEPT_FILE]: KEPT,
    });
    const text = thirdPartyNoticesText({
      files: [join(root, "node_modules/pointer/index.js")],
      supplementsFile: supplementsFile(root),
    });
    expect(text.slice(HEADER.length)).toBe(
      [
        ...heading("Apache-2.0"),
        "",
        `[pointer-Apache-2.0.txt, copied from https://example.test/pointer/LICENSE.md]\n\n${SHORT_NOTICE}`,
        MARK,
        "",
        KEPT,
      ].join("\n"),
    );
  });

  it("reads a package that names the licence inside an expression, and not one that names others only", () => {
    for (const license of ["(MIT OR Apache-2.0)", "apache-2.0 AND MIT"]) {
      const text = sections({
        ...pointer(license, { "node_modules/pointer/LICENSE": "MIT, or see Apache\n" }),
        [KEPT_FILE]: KEPT,
      });
      expect(text.endsWith(`${MARK}\n\n${KEPT}`), license).toBe(true);
    }
    // No kept file: a build with no section that declares the licence never asks for it.
    for (const license of ["MIT", "Apache-1.1", "Apache-2.0-custom", undefined]) {
      const text = sections(pointer(license, { "node_modules/pointer/LICENSE": SHORT_NOTICE }));
      expect(text, String(license)).not.toContain("copied from");
    }
  });

  it("is added to each section that lacks the terms and to no other, when one build holds several", () => {
    const full = `${FIRST}\n1. Definitions. "Work" shall mean the work of authorship, whether in Source or Object form.\n${LAST}\n`;
    const root = tree({
      "node_modules/plain/package.json": manifest("plain", "1.0.0", "MIT"),
      "node_modules/plain/LICENSE": "MIT plain\n",
      "node_modules/plain/index.js": "",
      "node_modules/first/package.json": manifest("first", "1.0.0", "Apache-2.0"),
      "node_modules/first/LICENSE": SHORT_NOTICE,
      "node_modules/first/index.js": "",
      "node_modules/full/package.json": manifest("full", "1.0.0", "Apache-2.0"),
      "node_modules/full/LICENSE": full,
      "node_modules/full/index.js": "",
      "node_modules/last/package.json": manifest("last", "1.0.0", "Apache-2.0"),
      "node_modules/last/LICENSE": SHORT_NOTICE,
      "node_modules/last/index.js": "",
      // No licence file: the supplement holds the terms.
      "node_modules/supplied/package.json": manifest("supplied", "1.0.0", "Apache-2.0"),
      "node_modules/supplied/index.js": "",
      "app/third-party-notices/supplements.json": JSON.stringify([
        {
          package: "supplied",
          license: "Apache-2.0",
          file: "supplied-Apache-2.0.txt",
          source: "https://example.test/supplied/LICENSE",
        },
      ]),
      "app/third-party-notices/supplied-Apache-2.0.txt": full,
      [KEPT_FILE]: KEPT,
    });
    const text = thirdPartyNoticesText({
      files: ["first", "full", "last", "supplied"].map((name) =>
        join(root, `node_modules/${name}/index.js`),
      ),
      supplementsFile: supplementsFile(root),
    });
    const [, ...bodies] = text.split(new RegExp(`${RULE}\\n.+\\n.+\\n${RULE}\\n`));
    expect(bodies.map((body) => body.includes(MARK))).toEqual([true, false, true, false]);
    for (const body of [bodies[0], bodies[2]]) {
      expect(body?.replace(/\n$/, "").endsWith(`${MARK}\n\n${KEPT}`)).toBe(true);
    }
    // Without the kept file, the message names the package that declares the licence.
    rmSync(join(root, KEPT_FILE));
    expect(() =>
      thirdPartyNoticesText({
        files: ["plain", "last", "first"].map((name) =>
          join(root, `node_modules/${name}/index.js`),
        ),
        supplementsFile: supplementsFile(root),
      }),
    ).toThrow("third-party notices: last@1.0.0 declares the licence Apache-2.0, so");
  });

  it("stops, naming the package, the file and the address, when a section declares the licence and the file is missing", () => {
    const stopped =
      /^third-party notices: pointer@4\.0\.4 declares the licence Apache-2\.0, so the build reads the terms of that licence from \S+app\/third-party-notices\/Apache-2\.0\.txt, which is missing\. Copy it unchanged from https:\/\/www\.apache\.org\/licenses\/LICENSE-2\.0\.txt$/;
    expect(() =>
      sections(pointer("Apache-2.0", { "node_modules/pointer/LICENSE.md": SHORT_NOTICE })),
    ).toThrow(stopped);
    // The terms are read from the kept file, so a package that ships them stops the build too.
    expect(() =>
      sections(
        pointer("Apache-2.0", { "node_modules/pointer/LICENSE": `${FIRST}\nterms\n${LAST}\n` }),
      ),
    ).toThrow(stopped);
  });

  it("stops when the kept file lacks either line of the terms, or holds them in the other order", () => {
    const files = pointer("Apache-2.0", { "node_modules/pointer/LICENSE.md": SHORT_NOTICE });
    const damaged = [
      KEPT.replace(`   ${FIRST}\n`, ""),
      KEPT.replace(`   ${LAST}\n`, ""),
      `${LAST}\n1. Definitions.\n${FIRST}\n`,
    ];
    for (const kept of damaged) {
      expect(() => sections({ ...files, [KEPT_FILE]: kept })).toThrow(
        /pointer@4\.0\.4 declares .+Apache-2\.0\.txt, which lacks the line "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION" or, after it, the line "END OF TERMS AND CONDITIONS"\. Copy it again from https:\/\/www\.apache\.org\/licenses\/LICENSE-2\.0\.txt$/,
      );
    }
  });
});

describe("the packages a stylesheet takes in by bare name", () => {
  const INSTALLED = {
    "node_modules/tailwindcss/package.json": manifest("tailwindcss", "4.0.0", "MIT"),
    "node_modules/@scope/theme/package.json": manifest("@scope/theme", "1.0.0", "MIT"),
    "node_modules/plugin/package.json": manifest("plugin", "1.0.0", "MIT"),
  };

  it("are, for every @import, @plugin and @config in any case: a named package's manifest, a relative file, and what an imported stylesheet takes in itself", () => {
    const root = tree({
      ...INSTALLED,
      "node_modules/preset/package.json": manifest("preset", "1.0.0", "MIT"),
      "node_modules/@scope/theme/css/neutral.css": '@plugin "../dist/typography.js";\n',
      "node_modules/@scope/theme/dist/typography.js": "",
      "app/app.css": [
        '/* @import "commented-out"; */',
        '@import "tailwindcss" source(none);',
        "@IMPORT url('@scope/theme/css/neutral.css');",
        '@import "./tokens";',
        '@import "https://example.test/remote.css";',
        '@source not "../**/*.md";',
        '.a::before { content: "@import \\"quoted\\""; }',
        "@media (min-width: 1px) { .b { color: red } }",
      ].join("\n"),
      "app/tokens": '@plugin "plugin/typography";\n@config "preset/tailwind.config.js";\n',
    });
    expect(stylesheetPackageFiles(join(root, "app/app.css"))).toEqual([
      join(root, "node_modules/tailwindcss/package.json"),
      join(root, "node_modules/@scope/theme/package.json"),
      join(root, "node_modules/@scope/theme/dist/typography.js"),
      join(root, "app/tokens"),
      join(root, "node_modules/plugin/package.json"),
      join(root, "node_modules/preset/package.json"),
    ]);
  });

  it("stop on a package that is not installed, a relative file that is missing, and an at-rule that names nothing in quotes", () => {
    const missing = tree({ "app/app.css": '@import "absent";\n' });
    expect(() => stylesheetPackageFiles(join(missing, "app/app.css"))).toThrow(
      "takes in the package absent, which is not installed",
    );
    const gone = tree({ "app/app.css": '@import "./gone.css";\n' });
    expect(() => stylesheetPackageFiles(join(gone, "app/app.css"))).toThrow(
      "has an @import of ./gone.css, which is no file",
    );
    const unquoted = tree({
      ...INSTALLED,
      "app/app.css": "@import url(tailwindcss);\n",
    });
    expect(() => stylesheetPackageFiles(join(unquoted, "app/app.css"))).toThrow(
      "has an @import that names nothing in quotes",
    );
    const open = tree({ "app/app.css": "/* never closed" });
    expect(() => stylesheetPackageFiles(join(open, "app/app.css"))).toThrow(
      "ends inside a comment",
    );
  });

  it("finds a package from the asking directory upwards, by its real path", () => {
    const root = tree({ ...INSTALLED, "apps/web/app/x.css": "" });
    expect(installedManifest("tailwindcss", join(root, "apps/web"))).toBe(
      join(root, "node_modules/tailwindcss/package.json"),
    );
  });
});
