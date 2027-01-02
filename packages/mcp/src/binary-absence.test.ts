import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { productTools } from "./tools";

// A URL that authorizes a transfer can expose bytes just as a direct download can.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** The one set every assertion below walks, derived once. */
const SWEPT_NAMES: readonly string[] = productTools.map((tool) => tool.name);

/** What one tool's two schemas carry, at any depth. */
interface SweptSchema {
  /** Property names, i.e. the keys sitting under a `properties` object. */
  readonly properties: readonly string[];
  /** Everything else — the JSON-Schema keywords themselves. */
  readonly keywords: readonly string[];
}

function walk(node: unknown, underProperties: boolean, into: SweptSets, path: string[] = []): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, false, into, [...path, "[]"]);
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (underProperties) {
      const isMaterialInput =
        key === "base64" &&
        JSON.stringify(path) ===
          JSON.stringify(["register_material", "input", "properties", "file", "properties"]);
      if (!isMaterialInput) into.properties.add(key);
    } else into.keywords.add(key);
    // The recursion is the whole point: a widened top-level object hides an
    // added field one level down, where a top-level read never looks.
    walk(value, key === "properties", into, [...path, key]);
  }
}

interface SweptSets {
  readonly properties: Set<string>;
  readonly keywords: Set<string>;
}

function sweep(tool: (typeof productTools)[number]): SweptSchema {
  const into: SweptSets = { properties: new Set(), keywords: new Set() };
  for (const io of ["input", "output"] as const) {
    const shape = io === "input" ? tool.inputSchema : tool.outputSchema;
    walk(
      z.toJSONSchema(z.object(shape), {
        io,
        unrepresentable: "any",
        cycles: "ref",
        reused: "inline",
      }),
      false,
      into,
      [tool.name, io],
    );
  }
  return { properties: [...into.properties], keywords: [...into.keywords] };
}

const SWEPT_SCHEMAS: ReadonlyMap<string, SweptSchema> = new Map(
  productTools.map((tool) => [tool.name, sweep(tool)] as const),
);

/**
 * Normalized before matching, so the token list cannot miss on casing or on a
 * separator alone: tool names are snake_case and property names camelCase, and
 * a list spelled in one convention reads nothing in the other.
 */
function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Count presigned uploads too. They give the caller a way to send bytes.
const BANNED_BINARY_TOKENS = [
  "base64",
  "binary",
  "blob",
  "buffer",
  "bytes",
  "contenttype",
  "datauri",
  "encoding",
  "filecontent",
  "filedata",
  "mediatype",
  "mimetype",
  "multipart",
  "octetstream",
  "presign",
  "signedurl",
  "upload",
] as const;

/**
 * Real collisions only, each with its reason. Measured against the whole
 * registry there are none today, so this is pinned EMPTY and the pin binds in
 * the ADD direction — a silent exemption is otherwise the cheapest way to land
 * a byte-carrying field. A legitimate `sizeBytes` would go here, with a reason,
 * and so would a byteless `profileContent` / `profileData`: the tokens match as
 * substrings AFTER separator-stripping, which is what makes them casing-proof
 * and also what makes those two normalize onto `filecontent` / `filedata`.
 */
const ALLOWED_COLLISIONS: readonly string[] = [];

/** Net (a): the JSON-Schema keywords that SAY a string is bytes. */
const CONTENT_KEYWORDS = ["contentEncoding", "contentMediaType"] as const;

function bannedHits(
  names: Iterable<string>,
  allowed: readonly string[] = ALLOWED_COLLISIONS,
): string[] {
  const exempt = new Set(allowed.map(normalize));
  return [...names].filter(
    (name) =>
      !exempt.has(normalize(name)) &&
      BANNED_BINARY_TOKENS.some((token) => normalize(name).includes(token)),
  );
}

function contentKeywordHits(schemas: Iterable<readonly [string, SweptSchema]>): string[] {
  const hits: string[] = [];
  for (const [name, schema] of schemas) {
    for (const key of [...schema.keywords, ...schema.properties]) {
      if (CONTENT_KEYWORDS.some((banned) => banned === key)) hits.push(`${name}.${key}`);
    }
  }
  return hits;
}

/** Shapes someone would plausibly register if this absence were reopened by hand. */
const BANNED_SHAPES = [
  "avatarBase64",
  "avatar_bytes",
  "imageBinary",
  "fileBlob",
  "contentBuffer",
  "contentType",
  "bodyEncoding",
  "mediaType",
  "mimeType",
  "dataUri",
  "file_content",
  "fileData",
  "multipartBody",
  "octet_stream",
  "presignedPutUrl",
  "signedUrl",
  "uploadUrl",
] as const;

describe("only register_material takes file bytes, and no tool returns bytes", () => {
  it("pins the swept set: the whole registry, in registration order", () => {
    // An empty list would pass every absence check. This comparison catches a filtered list
    // even when it exceeds the minimum size. The scope and surface tests check registry
    // membership.
    expect(SWEPT_NAMES).toEqual(productTools.map((tool) => tool.name));
    expect([...SWEPT_SCHEMAS.keys()]).toEqual(productTools.map((tool) => tool.name));
    expect(productTools.length).toBeGreaterThanOrEqual(102);
  });

  it("proves the walk recurses, and reads the top level too", () => {
    const tool = productTools.find((entry) => entry.name === "update_candidate_profile");
    if (tool === undefined) throw new Error("update_candidate_profile must stay registered");
    const topLevel = Object.keys(tool.inputSchema);
    const swept = SWEPT_SCHEMAS.get("update_candidate_profile")?.properties ?? [];
    // `basics` exists ONLY under `profile`, so its presence is the recursion
    // itself; `expectedVersion` is top-level, so the pair fails in opposite
    // directions — a top-level-only read loses the first, a `$defs`-only read
    // the second. The `not.toContain` is what keeps `basics` nested-only rather
    // than nested-only-today.
    expect(topLevel).toEqual(["personId", "profile", "expectedVersion"]);
    expect(topLevel).not.toContain("basics");
    expect(swept).toContain("basics");
    expect(swept).toContain("expectedVersion");
  });

  it("sweeps a non-empty schema for every tool", () => {
    const empty = [...SWEPT_SCHEMAS]
      .filter(([, schema]) => schema.properties.length === 0)
      .map(([name]) => name);
    expect(empty).toEqual([]);
  });

  it("pins the collision allowlist empty", () => {
    expect(ALLOWED_COLLISIONS).toEqual([]);
  });

  it("actually fires on the shapes it bans, and honours the allowlist", () => {
    expect(bannedHits(BANNED_SHAPES)).toEqual([...BANNED_SHAPES]);
    for (const name of BANNED_SHAPES) {
      expect(SWEPT_NAMES, `${name} must not be registered`).not.toContain(name);
    }
    // Every token exercised by at least one shape: an unreached token is a
    // spelling nobody has ever tested, which is how a camelCase surface met a
    // snake_case list and reported green.
    for (const token of BANNED_BINARY_TOKENS) {
      expect(
        BANNED_SHAPES.some((shape) => normalize(shape).includes(token)),
        `${token} must be exercised by a banned shape`,
      ).toBe(true);
    }
    // The allowlist is pinned empty, so the live sweep never exercises it;
    // without this pair, deleting the exemption arm would change no result.
    expect(bannedHits(["sizeBytes"])).toEqual(["sizeBytes"]);
    expect(bannedHits(["sizeBytes"], ["sizeBytes"])).toEqual([]);
  });

  it("registers no other tool name or property carrying a byte token", () => {
    const properties = new Set<string>();
    for (const schema of SWEPT_SCHEMAS.values()) {
      for (const property of schema.properties) properties.add(property);
    }
    expect(bannedHits(SWEPT_NAMES)).toEqual([]);
    expect(bannedHits(properties)).toEqual([]);
  });

  it("declares no contentEncoding / contentMediaType anywhere on the surface", () => {
    expect(contentKeywordHits(SWEPT_SCHEMAS)).toEqual([]);
  });

  it("fires on a declared content keyword (positive control for net (a))", () => {
    // The live sweep is empty by construction, so nothing above ever proves
    // this detector RUNS. Build a schema that declares both keywords and put it
    // through the same walk: emptying or narrowing CONTENT_KEYWORDS fails here.
    const into: SweptSets = { properties: new Set(), keywords: new Set() };
    const declared = z.object({
      seal: z.base64(),
      stamp: z.string().meta({ contentMediaType: "image/png" }),
    });
    walk(z.toJSONSchema(declared, { io: "input" }), false, into);
    const synthetic: SweptSchema = {
      properties: [...into.properties],
      keywords: [...into.keywords],
    };
    expect(contentKeywordHits([["synthetic", synthetic]]).sort()).toEqual([
      "synthetic.contentEncoding",
      "synthetic.contentMediaType",
    ]);
  });

  it("keeps @matchwire/storage out of packages/mcp's manifest", () => {
    // Ground ②, mechanized: the presign capability is not merely unused here,
    // it is unreachable — and adding it would register a new writer in
    // `NON_DB_PII_STORE_CLASSIFICATION` before any tool could use it.
    const manifest = JSON.parse(
      readFileSync(join(repoRoot, "packages", "mcp", "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const declared = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ];
    // Floor first: a wrong path or a renamed field would pass the absence for
    // the wrong reason.
    expect(declared).toContain("@matchwire/schema");
    expect(declared).not.toContain("@matchwire/storage");
  });
});
