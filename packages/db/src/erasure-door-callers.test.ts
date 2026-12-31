import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";
import { isSweepTarget, type SourceFile } from "./choke-write-coverage";
import {
  ERASURE_DOOR_CALLERS,
  ERASURE_DOOR_MODULES,
  findErasureDoorViolations,
  listErasureDoorReferrers,
  listErasureDoorSymbols,
} from "./erasure-door-callers";

/**
 * The canon's deletion rule as a PR gate: account deletion is, with
 * accepting the terms of service, one of the two acts only the person on the
 * screen performs (docs/product-canon.md §5), so the execution sources that
 * reference the deletion doors are a closed set pinned BY IDENTITY to
 * `ERASURE_DOOR_CALLERS`. Completeness belongs to a walk, never to grep: a
 * `readdirSync` sweep over apps + packages under `isSweepTarget` (ADR-0101's
 * scope) cannot skip a file the way a tool's ignore rules can. DB-free, runs
 * under `pnpm test`. The MCP-side face of the same rule is
 * `CANON_PERSON_ONLY_ACTS` in `packages/mcp/src/governance-wall.test.ts`.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

function walk(dir: string, paths: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!GENERATED.directories.has(entry.name)) walk(join(dir, entry.name), paths);
    } else if (entry.isFile() && !GENERATED.files.has(entry.name)) {
      paths.push(join(dir, entry.name));
    }
  }
  return paths;
}

/** Every in-scope real source file, as repo-root-relative POSIX paths. */
function listRealSourcePaths(): string[] {
  const paths: string[] = [];
  for (const layer of ["apps", "packages"]) {
    for (const entry of readdirSync(join(repoRoot, layer), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const dir of ["app", "src"]) {
        let files: string[];
        try {
          files = walk(join(repoRoot, layer, entry.name, dir));
        } catch {
          continue; // the layout dir does not exist for this workspace
        }
        for (const file of files) {
          const path = relative(repoRoot, file).split(sep).join("/");
          if (isSweepTarget(path)) paths.push(path);
        }
      }
    }
  }
  return paths.sort();
}

function readRealSources(): SourceFile[] {
  return listRealSourcePaths().map((path) => ({
    path,
    content: readFileSync(join(repoRoot, path), "utf8"),
  }));
}

// Read during collection to keep filesystem latency outside each test's timeout.
const REAL_SOURCES = readRealSources();
const REAL_SOURCE_PATHS = REAL_SOURCES.map((source) => source.path);

/** The declared referrer set per door, sorted — the shape the identity pin compares. */
function declaredReferrers(): Record<string, string[]> {
  return Object.fromEntries(
    listErasureDoorSymbols().map((symbol) => [
      symbol,
      ERASURE_DOOR_CALLERS[symbol].map((caller) => caller.path).sort(),
    ]),
  );
}

/**
 * The sweep parses every candidate file in the repo (read once at module scope
 * above); the budget bounds a hang, not the sweep's speed (the choke-write
 * sweep's reasoning).
 */
const SWEEP_TIMEOUT_MS = 60_000;

describe("erasure-door caller sweep over the real source tree (the PR gate)", () => {
  it(
    "the measured referrers of every door are exactly the declared callers (identity)",
    () => {
      const sources = REAL_SOURCES;
      expect(listErasureDoorReferrers(sources)).toEqual(declaredReferrers());
      expect(findErasureDoorViolations(sources)).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it("the declared callers are the choke module, its composer, the barrel and the two web data tabs — nothing else", () => {
    // A widening of the registry is a new screen of the person's own, argued
    // in review and reflected HERE; a tool, a REST route or a job never joins.
    expect(declaredReferrers()).toEqual({
      deleteCandidateAccount: [
        "apps/web/app/profile.server.ts",
        "packages/db/src/candidate-account.ts",
        "packages/db/src/index.ts",
      ],
      deletePerson: ["packages/db/src/delete-person.ts", "packages/db/src/index.ts"],
      erasePerson: [
        "apps/web/app/routes/api-org-settings-data.tsx",
        "packages/db/src/candidate-account.ts",
        "packages/db/src/delete-person.ts",
        "packages/db/src/index.ts",
      ],
    });
    for (const symbol of listErasureDoorSymbols()) {
      for (const caller of ERASURE_DOOR_CALLERS[symbol]) {
        expect(caller.why.length, `${symbol} ← ${caller.path} must say why`).toBeGreaterThan(0);
      }
    }
  });

  it("the registry's keys and the module ledger name the same three doors", () => {
    expect(listErasureDoorSymbols()).toEqual([
      "deleteCandidateAccount",
      "deletePerson",
      "erasePerson",
    ]);
    expect(Object.keys(ERASURE_DOOR_MODULES)).toEqual(listErasureDoorSymbols());
  });

  it("the sweep targets are real: @matchwire/db does export every door verb", () => {
    for (const [symbol, module] of Object.entries(ERASURE_DOOR_MODULES)) {
      const source = readFileSync(join(repoRoot, "packages/db/src", module), "utf8");
      expect(source, `${module} must export ${symbol}`).toContain(
        `export async function ${symbol}(`,
      );
    }
  });

  it(
    "every declared caller exists in the sweep scope (a module rename must update the registry)",
    () => {
      const realPaths = new Set(REAL_SOURCE_PATHS);
      const missing = listErasureDoorSymbols()
        .flatMap((symbol) => ERASURE_DOOR_CALLERS[symbol].map((caller) => caller.path))
        .filter((path) => !realPaths.has(path));
      expect(missing).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "the sweep scope is non-trivial and reaches the MCP, REST and web surfaces",
    () => {
      const paths = REAL_SOURCE_PATHS;
      // Guards against a silent walk regression that would green-wash the gate:
      // the surfaces a rogue caller would land on must be inside the walk.
      expect(paths.length).toBeGreaterThan(100);
      expect(paths).toContain("packages/mcp/src/tools.ts");
      expect(paths).toContain("apps/backend/src/app.ts");
      expect(paths).toContain("apps/web/app/root.tsx");
      expect(paths).toContain("packages/jobs/src/index.ts");
    },
    SWEEP_TIMEOUT_MS,
  );
});

describe("findErasureDoorViolations (fixture-injected)", () => {
  const source = (path: string, content: string): SourceFile => ({ path, content });

  it("an MCP tool importing erasePerson is one violation", () => {
    const rogue = source(
      "packages/mcp/src/rogue-tool.ts",
      'import { erasePerson } from "@matchwire/db";\nexport const t = erasePerson;\n',
    );
    expect(findErasureDoorViolations([rogue])).toEqual([
      { path: "packages/mcp/src/rogue-tool.ts", symbol: "erasePerson", line: 1 },
    ]);
  });

  it("a REST route calling deleteCandidateAccount is one violation", () => {
    const rogue = source(
      "apps/backend/src/rogue.ts",
      'import { getDb } from "@matchwire/db";\n\nexport async function close(id: string) {\n  await deleteCandidateAccount(getDb(), id, edges);\n}\n',
    );
    expect(findErasureDoorViolations([rogue])).toEqual([
      { path: "apps/backend/src/rogue.ts", symbol: "deleteCandidateAccount", line: 4 },
    ]);
  });

  it("a job calling the inner sweep deletePerson is one violation", () => {
    const rogue = source(
      "packages/jobs/src/rogue.ts",
      "export async function run(db: unknown, id: string) {\n  await deletePerson(db, id);\n}\n",
    );
    expect(findErasureDoorViolations([rogue])).toEqual([
      { path: "packages/jobs/src/rogue.ts", symbol: "deletePerson", line: 2 },
    ]);
  });

  it("prose is not a reference: a comment, a string with other words, a template with substitutions (the avatar.server.ts shape)", () => {
    const prose = source(
      "apps/web/app/avatar.server.ts",
      [
        "/**",
        " * The person's avatar object is deleted by `erasePerson` (ADR-0092),",
        " * never here; deleteCandidateAccount composes the same choke.",
        " */",
        "// deletePerson is the inner sweep.",
        'const note = "erasePerson runs last";',
        "const tpl = `deleteCandidateAccount: ${note}`;",
        "export const avatar = { note, tpl };",
        "",
      ].join("\n"),
    );
    expect(findErasureDoorViolations([prose])).toEqual([]);
    expect(listErasureDoorReferrers([prose])).toEqual({
      deleteCandidateAccount: [],
      deletePerson: [],
      erasePerson: [],
    });
  });

  it("an aliased import is a reference (the specifier's property name is an identifier)", () => {
    const rogue = source(
      "packages/mcp/src/rogue-alias.ts",
      'import { erasePerson as wipe } from "@matchwire/db";\nexport { wipe };\n',
    );
    expect(findErasureDoorViolations([rogue])).toEqual([
      { path: "packages/mcp/src/rogue-alias.ts", symbol: "erasePerson", line: 1 },
    ]);
  });

  it("a namespace member access is a reference", () => {
    const rogue = source(
      "apps/backend/src/rogue-ns.ts",
      'import * as db from "@matchwire/db";\nexport const close = db.deleteCandidateAccount;\n',
    );
    expect(findErasureDoorViolations([rogue])).toEqual([
      { path: "apps/backend/src/rogue-ns.ts", symbol: "deleteCandidateAccount", line: 2 },
    ]);
  });

  it("a unicode-escaped spelling is parsed and counted (the pre-filter cannot see it, the parser can)", () => {
    const escaped = source(
      "packages/mcp/src/rogue-escaped.ts",
      'import { eras\\u0065Person } from "@matchwire/db";\nexport const t = erasePerson;\n',
    );
    // The raw text carries no whole-word `erasePerson` on line 1, only the
    // escape; the identifier's text after parsing does.
    expect(/\berasePerson\b/.test(escaped.content.split("\n")[0] ?? "")).toBe(false);
    expect(findErasureDoorViolations([escaped])).toEqual([
      { path: "packages/mcp/src/rogue-escaped.ts", symbol: "erasePerson", line: 1 },
    ]);
    const escapedAccess = source(
      "apps/backend/src/rogue-escaped.ts",
      'import * as db from "@matchwire/db";\nexport const sweep = db.delet\\u0065Person;\n',
    );
    expect(findErasureDoorViolations([escapedAccess])).toEqual([
      { path: "apps/backend/src/rogue-escaped.ts", symbol: "deletePerson", line: 2 },
    ]);
    // A string key can hide a letter with escapes an identifier cannot use:
    // `\x`, an octal digit, a line continuation. Each forces the parse too.
    const stringEscapes: [string, number][] = [
      ['import * as db from "@matchwire/db";\nexport const e = db["eras\\x65Person"];\n', 2],
      ['import * as db from "@matchwire/db";\nexport const e = db["eras\\145Person"];\n', 2],
      ['import * as db from "@matchwire/db";\nexport const e = db["erase\\\nPerson"];\n', 2],
    ];
    for (const [content, line] of stringEscapes) {
      const path = "packages/jobs/src/rogue-string-escape.ts";
      expect(findErasureDoorViolations([source(path, content)]), content).toEqual([
        { path, symbol: "erasePerson", line },
      ]);
    }
  });

  it("a string whose whole text is the spelling is a reference in every value position (one rule)", () => {
    const keyed = source(
      "apps/backend/src/rogue-keyed.ts",
      [
        'import * as db from "@matchwire/db";',
        'export const erase = db["erasePerson"];',
        "export const close = db[`deleteCandidateAccount`];",
        'export const label = "the deletePerson sweep";',
        "",
      ].join("\n"),
    );
    expect(findErasureDoorViolations([keyed])).toEqual([
      { path: "apps/backend/src/rogue-keyed.ts", symbol: "erasePerson", line: 2 },
      { path: "apps/backend/src/rogue-keyed.ts", symbol: "deleteCandidateAccount", line: 3 },
    ]);
    // The shapes a per-shape detector would have to enumerate one by one —
    // a wrapped key, a destructuring, a string-named import specifier, a
    // reflective read, a key parked in a const — all fall under the same rule.
    const shapes: [string, string, number][] = [
      [
        'import * as db from "@matchwire/db";\nexport const e = db[("erasePerson" as const)];\n',
        "erasePerson",
        2,
      ],
      [
        'import * as db from "@matchwire/db";\nexport const { "deletePerson": sweep } = db;\n',
        "deletePerson",
        2,
      ],
      [
        'import { "deleteCandidateAccount" as close } from "@matchwire/db";\nexport { close };\n',
        "deleteCandidateAccount",
        1,
      ],
      [
        'import * as db from "@matchwire/db";\nexport const e = Reflect.get(db, "erasePerson");\n',
        "erasePerson",
        2,
      ],
      [
        'import * as db from "@matchwire/db";\nconst key = "deletePerson";\nexport const s = db[key];\n',
        "deletePerson",
        2,
      ],
    ];
    for (const [content, symbol, line] of shapes) {
      const path = "packages/jobs/src/rogue-shape.ts";
      expect(findErasureDoorViolations([source(path, content)]), content).toEqual([
        { path, symbol, line },
      ]);
    }
  });

  it("a type position is not a reference (no runtime reach)", () => {
    const typed = source(
      "packages/jobs/src/typed.ts",
      [
        'import type * as db from "@matchwire/db";',
        'export type Door = "erasePerson" | "deletePerson";',
        "export type Erase = typeof db.deleteCandidateAccount;",
        "",
      ].join("\n"),
    );
    expect(findErasureDoorViolations([typed])).toEqual([]);
  });

  it("a .tsx source is parsed as TSX: a reference nested inside JSX is counted (a TS parse would miss it)", () => {
    // Only the JSX carries the spelling here — a namespace import keeps line 1
    // clean — so the TSX script kind is what finds it, not the import.
    const route = source(
      "apps/web/app/routes/rogue.tsx",
      [
        'import * as db from "@matchwire/db";',
        "export default function Route() {",
        '  return <div><p>x</p><button type="button" onClick={() => void db.erasePerson(db, id, edges)}>x</button></div>;',
        "}",
        "",
      ].join("\n"),
    );
    expect(findErasureDoorViolations([route])).toEqual([
      { path: "apps/web/app/routes/rogue.tsx", symbol: "erasePerson", line: 3 },
    ]);
  });

  it("a longer identifier that merely starts with a door's spelling is not a reference", () => {
    const lookalike = source(
      "packages/db/src/webhooks.ts",
      "export async function deletePersonWebhookEndpoint(id: string) {\n  return id;\n}\nexport const erasePersonalNote = 1;\n",
    );
    expect(findErasureDoorViolations([lookalike])).toEqual([]);
  });

  it("a property key is a slot, not a reference; a shorthand property and a member access are", () => {
    const keys = source(
      "packages/jobs/src/keys.ts",
      [
        "interface Doors {",
        "  erasePerson: string;",
        '  "deleteCandidateAccount": number;',
        "  deletePerson(): void;",
        "}",
        "export const doors = { erasePerson: 1, deleteCandidateAccount: 2 } satisfies Partial<Doors>;",
        'export const quoted = { "deletePerson": 3 };',
        "export class Holder {",
        "  get erasePerson() {",
        "    return 1;",
        "  }",
        "  set deletePerson(_v: number) {}",
        "}",
        "",
      ].join("\n"),
    );
    expect(findErasureDoorViolations([keys])).toEqual([]);
    const shorthand = source(
      "packages/jobs/src/shorthand.ts",
      'import { erasePerson } from "@matchwire/db";\nexport const doors = { erasePerson };\n',
    );
    expect(findErasureDoorViolations([shorthand])).toEqual([
      { path: "packages/jobs/src/shorthand.ts", symbol: "erasePerson", line: 1 },
    ]);
  });

  it("the real declared callers are green as they stand, and a TSX route parses", () => {
    const declared = [
      "apps/web/app/profile.server.ts",
      "apps/web/app/routes/api-org-settings-data.tsx",
    ].map((path) => source(path, readFileSync(join(repoRoot, path), "utf8")));
    expect(findErasureDoorViolations(declared)).toEqual([]);
    expect(listErasureDoorReferrers(declared)).toEqual({
      deleteCandidateAccount: ["apps/web/app/profile.server.ts"],
      deletePerson: [],
      erasePerson: ["apps/web/app/routes/api-org-settings-data.tsx"],
    });
  });

  it("the same route's content is a violation under a path the registry does not declare", () => {
    // The declaration is by PATH: copying a legitimate screen's code into a
    // tool file does not inherit the screen's standing.
    const moved = source(
      "packages/mcp/src/erase-tool.ts",
      readFileSync(join(repoRoot, "apps/web/app/routes/api-org-settings-data.tsx"), "utf8"),
    );
    expect(findErasureDoorViolations([moved]).map((violation) => violation.symbol)).toEqual([
      "erasePerson",
    ]);
  });

  it("a reference on an excluded path never reaches the detector (isSweepTarget owns the scope)", () => {
    const outOfScope: SourceFile[] = [
      source(
        "packages/mcp/src/analytics-tools.integration.test.ts",
        'import { deletePerson } from "@matchwire/db";\n',
      ),
      source("packages/db/src/testing/harness.ts", "await deletePerson(db, id);\n"),
      source("packages/db/src/scripts/seed-org.ts", "await erasePerson(db, id, edges);\n"),
    ];
    const inScope = outOfScope.filter((file) => isSweepTarget(file.path));
    expect(inScope).toEqual([]);
    expect(findErasureDoorViolations(outOfScope)).toHaveLength(3);
  });
});
