import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clusterIdentityWarning,
  deriveTestDatabaseKey,
  describeConnectionFailure,
  readDotenvValue,
  resolveBaseDatabaseUrl,
  testDatabaseLikePattern,
  testDatabaseName,
  runNamespaceOf,
  testDatabasePrefix,
} from "./harness";

// Vitest module isolation resets the harness counter per file, so
// an identical (workerId, pid, counter) tuple recurs across files within a
// worker — names must still never collide, or a later file's pre-create
// FORCE-drop kills an earlier file's residual connections.
describe("testDatabaseName", () => {
  it("yields distinct names for an identical (workerId, pid, counter) tuple", () => {
    const a = testDatabaseName("1", 12345, 0);
    const b = testDatabaseName("1", 12345, 0);
    expect(a).not.toBe(b);
  });

  it("keeps the per-checkout keyed prefix that globalSetup sweeps", () => {
    // The key is checkout-dependent (dev-ports web port, or MW_TEST_DB_KEY),
    // so assert the shape through the real prefix rather than a literal.
    const prefix = testDatabasePrefix();
    expect(prefix).toMatch(/^mw_test_[a-z0-9]{1,16}_$/);
    expect(testDatabaseName("1", 12345, 0).startsWith(prefix)).toBe(true);
    // prefix is [a-z0-9_] only, so it is regex-safe to inline.
    expect(testDatabaseName("7", 999, 3)).toMatch(new RegExp(`^${prefix}7_999_3_[0-9a-f]{8}$`));
  });
});

// The key namespaces every test database per checkout. Derivation is
// unit-tested through the pure function with an injected spawner — no child
// process, no database.
describe("runNamespaceOf", () => {
  it("reads the namespace of a name that carries a run token", () => {
    expect(runNamespaceOf("mw_test_5173_r0a1b2c_template")).toBe("mw_test_5173_r0a1b2c_");
    expect(runNamespaceOf("mw_test_ka_rffffff_1_4242_0_ab12cd34")).toBe("mw_test_ka_rffffff_");
  });

  it("reads no run in a name of the harness before runs had namespaces", () => {
    expect(runNamespaceOf("mw_test_5173_template")).toBeUndefined();
    expect(runNamespaceOf("mw_test_5173_refusal_4242_ab12cd34")).toBeUndefined();
    expect(runNamespaceOf("mw_test_5173_1_4242_0_ab12cd34")).toBeUndefined();
  });
});

describe("deriveTestDatabaseKey", () => {
  const neverSpawn = () => {
    throw new Error("dev-ports must not be spawned when MW_TEST_DB_KEY is set");
  };

  it("MW_TEST_DB_KEY wins over dev-ports derivation and is sanitized to [a-z0-9]", () => {
    expect(deriveTestDatabaseKey("My-Key.07", neverSpawn)).toBe("mykey07");
  });

  it("falls back to the spawned dev-ports web port when the env override is absent", () => {
    expect(deriveTestDatabaseKey(undefined, () => "5173\n")).toBe("5173");
    expect(deriveTestDatabaseKey("", () => "15234\n")).toBe("15234");
  });

  it("throws when the env override sanitizes to nothing instead of silently falling back", () => {
    expect(() => deriveTestDatabaseKey("---", neverSpawn)).toThrow(/MW_TEST_DB_KEY/);
  });

  it("throws when the sanitized env override exceeds 16 chars (63-char identifier guard)", () => {
    expect(() => deriveTestDatabaseKey("a".repeat(17), neverSpawn)).toThrow(/MW_TEST_DB_KEY/);
    expect(deriveTestDatabaseKey("a".repeat(16), neverSpawn)).toBe("a".repeat(16));
  });

  it("throws loud when dev-ports spawning fails and no override is set (no unkeyed fallback)", () => {
    expect(() =>
      deriveTestDatabaseKey(undefined, () => {
        throw new Error("spawn ENOENT");
      }),
    ).toThrow(/MW_TEST_DB_KEY/);
  });

  it("throws when dev-ports prints something that is not a port", () => {
    expect(() =>
      deriveTestDatabaseKey(undefined, () => "usage: dev-ports.mjs <web|backend>"),
    ).toThrow(/instead of a port/);
  });
});

/**
 * Interpret a SQL LIKE pattern (backslash escape, the Postgres default) as a
 * RegExp, so the tests assert MATCHING SEMANTICS, not just the pattern string.
 */
function likeToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === "\\") {
      i++;
      out += (pattern[i] as string).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (char === "%") {
      out += ".*";
    } else if (char === "_") {
      out += ".";
    } else {
      out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

// Teardown must sweep only this checkout's namespace. `_` is a
// single-character wildcard in LIKE, so an unescaped prefix would leak into
// other namespaces.
describe("testDatabaseLikePattern", () => {
  it("escapes every underscore in the prefix", () => {
    expect(testDatabaseLikePattern("mw_test_5173_")).toBe("mw\\_test\\_5173\\_%");
  });

  it("matches exactly the prefix's own template and worker names", () => {
    const like = likeToRegExp(testDatabaseLikePattern("mw_test_5173_"));
    expect(like.test("mw_test_5173_template")).toBe(true);
    expect(like.test("mw_test_5173_1_12345_0_abcd1234")).toBe(true);
    expect(like.test("mw_test_5173_legacy_12345")).toBe(true);
  });

  it("does not match another key's namespace", () => {
    const like = likeToRegExp(testDatabaseLikePattern("mw_test_5173_"));
    expect(like.test("mw_test_15173_template")).toBe(false);
    expect(like.test("mw_test_15173_1_12345_0_abcd1234")).toBe(false);
    // Without escaping, the trailing `_` wildcard would match the `3` here:
    // key 517's pattern must not swallow key 5173's databases.
    const shorterKey = likeToRegExp(testDatabaseLikePattern("mw_test_517_"));
    expect(shorterKey.test("mw_test_5173_template")).toBe(false);
  });

  it("treats underscores as literals, not single-character wildcards", () => {
    const like = likeToRegExp(testDatabaseLikePattern("mw_test_5173_"));
    // Every one of these matches the UNescaped `mw_test_5173_%`.
    expect(like.test("mw_test_5173xtemplate")).toBe(false);
    expect(like.test("mwxtestx5173xtemplate")).toBe(false);
  });
});

// The connection-target preconditions. `just test-int` loaded `.env`
// while a bare `pnpm --filter <pkg> test:int` did not, so the two paths could
// reach different clusters; and a raw pg error named neither the URL nor the
// port. All DB-free — the branches are pure functions.
describe("resolveBaseDatabaseUrl", () => {
  const noEnvFile = () => undefined;

  it("prefers DATABASE_URL over everything", () => {
    const resolved = resolveBaseDatabaseUrl("postgresql://u:p@host:1/db", () => "DATABASE_URL=x");
    expect(resolved).toEqual({ url: "postgresql://u:p@host:1/db", source: "DATABASE_URL" });
  });

  it("falls back to the repo root .env when DATABASE_URL is unset", () => {
    const resolved = resolveBaseDatabaseUrl(
      undefined,
      () => "# comment\nDATABASE_URL=postgresql://matchwire:pw@localhost:55432/matchwire\nX=1\n",
    );
    expect(resolved).toEqual({
      url: "postgresql://matchwire:pw@localhost:55432/matchwire",
      source: ".env",
    });
  });

  it("falls back to the built-in default when neither is present", () => {
    const resolved = resolveBaseDatabaseUrl(undefined, noEnvFile);
    expect(resolved.source).toBe("built-in default");
    expect(resolved.url).toContain("localhost:5432");
  });

  it("tolerates export prefixes and quoting in .env", () => {
    expect(readDotenvValue('export DATABASE_URL="postgres://a@b:5/c"', "DATABASE_URL")).toBe(
      "postgres://a@b:5/c",
    );
    expect(readDotenvValue("OTHER=1\n", "DATABASE_URL")).toBeUndefined();
  });
});

// A test that hands the cluster to another process asks the harness which
// cluster that is. The reader is the harness's own resolved string, not a
// second resolution and not a re-serialisation — with DATABASE_URL set, a
// caller passes on exactly what it passed when it read the variable itself.
describe("baseDatabaseUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // `|` in the password is what `URL` would percent-encode: a reader that
  // round-tripped the value through `new URL()` returns a different string.
  const raw = "postgresql://user:p|w@db.example.test:6543/base?sslmode=disable";

  it("returns the resolved string itself, and urlForDatabase builds on the same cluster", async () => {
    expect(new URL(raw).toString()).not.toBe(raw);
    vi.stubEnv("DATABASE_URL", raw);
    vi.resetModules();
    const fresh = await import("./harness");

    expect(fresh.baseDatabaseUrl()).toBe(raw);

    const base = new URL(raw);
    const other = new URL(fresh.urlForDatabase("other"));
    expect(other.pathname).toBe("/other");
    expect({
      protocol: other.protocol,
      username: other.username,
      password: other.password,
      host: other.host,
      search: other.search,
    }).toEqual({
      protocol: base.protocol,
      username: base.username,
      password: base.password,
      host: base.host,
      search: base.search,
    });
  });
});

describe("describeConnectionFailure", () => {
  const url = "postgresql://matchwire:supersecret@localhost:5432/postgres";

  it("explains 28P01 as a possible foreign Postgres on that port", () => {
    const message = describeConnectionFailure(url, ".env", { code: "28P01" });
    expect(message).toContain("localhost:5432");
    expect(message).toContain("ANOTHER Postgres");
    expect(message).toContain("docker ps --filter publish=5432");
    expect(message).toContain(".env");
  });

  it("never leaks the password, on any branch", () => {
    for (const error of [{ code: "28P01" }, { code: "ECONNREFUSED" }, new Error("boom")]) {
      const message = describeConnectionFailure(url, "DATABASE_URL", error);
      expect(message).not.toContain("supersecret");
      expect(message).toContain("***");
    }
  });

  it("points a non-auth failure at `just up`", () => {
    expect(describeConnectionFailure(url, "built-in default", { code: "ECONNREFUSED" })).toContain(
      "just up",
    );
  });
});

describe("clusterIdentityWarning", () => {
  it("names ParadeDB and the recovery command, with the password redacted", () => {
    const warning = clusterIdentityWarning("postgresql://matchwire:supersecret@localhost:5432/x");
    expect(warning).toContain("ParadeDB");
    expect(warning).toContain("just up");
    expect(warning).not.toContain("supersecret");
  });
});

// The harness reads assets by `join(here, "..", "..", <dir>)` from
// dist/testing/, so every such <dir> must ride in the published tarball: the
// workspace link shows the whole checkout and stays green, and a registry
// install hits ENOENT. `files` is the only thing pnpm pack reads, so the pin
// is the harness source against the manifest, no tarball needed; the dry-run
// audit in publish.yml sees the real tarball. The walk reads that one
// spelling, whitespace-tolerant because the formatter wraps a long call over
// lines; a hop written through an intermediate root or `new URL` is residue
// the dry-run audit's `expect` lines still catch.
describe("assets the harness reads relative to its dist location", () => {
  const testingDir = dirname(fileURLToPath(import.meta.url));
  const packageRoot = join(testingDir, "..", "..");
  const dirs = [
    ...readFileSync(join(testingDir, "harness.ts"), "utf8").matchAll(
      /join\(\s*here,\s*"\.\.",\s*"\.\.",\s*"([^"]+)"/g,
    ),
  ].map((match) => match[1] as string);
  const assetDirs = [...new Set(dirs)].sort();

  it("are exactly drizzle and paradedb (an empty walk is red, not green)", () => {
    expect(assetDirs).toEqual(["drizzle", "paradedb"]);
  });

  it("are every one listed in package.json `files` and present on disk", () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      files: string[];
    };
    for (const dir of assetDirs) {
      expect(manifest.files, `${dir} is read by the harness but missing from files`).toContain(dir);
      expect(existsSync(join(packageRoot, dir)), `packages/db/${dir} does not exist`).toBe(true);
    }
  });
});

// Bundled code resolves external imports at runtime. Development dependencies are absent in a
// published install.
describe("names tsup leaves external for dist to resolve at runtime", () => {
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const tsupConfigPath: string = join(packageRoot, "tsup.config.ts");
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };

  async function externalNames(): Promise<string[]> {
    const { default: config } = (await import(/* @vite-ignore */ tsupConfigPath)) as {
      default: unknown;
    };
    const resolved: unknown =
      typeof config === "function" ? await config({ watch: false }) : config;
    const external = (resolved as { external?: unknown }).external;
    const names = Array.isArray(external) ? external.filter((n) => typeof n === "string") : [];
    expect(names, "tsup leaves nothing external — the walk has nothing to pin").not.toEqual([]);
    return names;
  }

  it("are each declared in package.json dependencies (a devDependency alone is red)", async () => {
    for (const name of await externalNames()) {
      expect(
        manifest.dependencies,
        `${name} is left external by tsup but missing from dependencies`,
      ).toHaveProperty([name]);
    }
  });

  it("include the one the harness imports, graphile-worker", async () => {
    expect(await externalNames()).toContain("graphile-worker");
  });

  it("every peer is also a dependency, so an empty consumer resolves it", () => {
    for (const name of Object.keys(manifest.peerDependencies ?? {})) {
      expect(
        manifest.dependencies,
        `${name} is a peer but missing from dependencies`,
      ).toHaveProperty([name]);
    }
  });
});
