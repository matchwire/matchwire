import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import type * as PublicApi from "./index";
import { type EditionRegistry, getEdition, getExtension, hasExtension } from "./registry";
import { declareExtensionSlot, type EditionMetadata, editionMetadataSlot } from "./slots";
import { loadInlineEdition, resetEditionState } from "./testing";

const METADATA: EditionMetadata = { name: "@matchwire/registry-test", version: "0.0.1" };
const SRC = fileURLToPath(new URL(".", import.meta.url));

afterEach(() => {
  resetEditionState();
});

describe("typed extension registry", () => {
  it("register → get/has roundtrip returns the registered implementation", async () => {
    const slot = declareExtensionSlot<{ readonly label: string }>("test-roundtrip");
    const implementation = { label: "from-ee" };
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, implementation);
    });
    expect(hasExtension(slot)).toBe(true);
    expect(getExtension(slot)).toBe(implementation);
    expect(getExtension(editionMetadataSlot)).toEqual(METADATA);
  });

  it("get on an unregistered slot fails; has reports false", async () => {
    const slot = declareExtensionSlot<string>("test-unregistered");
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
    });
    expect(hasExtension(slot)).toBe(false);
    expect(() => getExtension(slot)).toThrow(
      /No implementation registered for extension slot "test-unregistered"/,
    );
  });

  it("double registration on the same slot throws", async () => {
    const slot = declareExtensionSlot<number>("test-double");
    let captured: EditionRegistry | undefined;
    await loadInlineEdition((registry) => {
      captured = registry;
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, 1);
    });
    expect(() => captured?.register(slot, 2)).toThrow(
      /Extension slot "test-double" is already registered/,
    );
    // The first registration is untouched by the failed second one.
    expect(getExtension(slot)).toBe(1);
    expect(getEdition()).toBe("ee");
  });
});

/**
 * The slot ids this package declares, sorted.
 * The SET of public names (values and types, both entries) is pinned in
 * `public-names.test.ts` against `../public-names.json`; this file keeps the
 * identity pins — the barrel and the per-kind barrel hand out the same objects —
 * and the census of slot declarations.
 */
const DECLARED_SLOT_IDS = [
  "account-after-commit",
  "anonymous-profile-return",
  "api-scopes",
  "bearer-key",
  "candidate-account-close-before-sweep",
  "candidate-profile-after-commit",
  "edition-metadata",
  "http-routes",
  "job-listing-after-commit",
  "job-posting-after-commit",
  "mcp-activity",
  "mcp-tools",
  "migration-journal",
  "notification-channels",
  "notification-kinds",
  "org-auth-before-provider-delete",
  "org-auth-intents",
  "org-members-intents",
  "org-signin-intents",
  "org-signup-after-issuance",
  "organization-relationship-gate",
  "pair-milestone-after-commit",
  "person-erasure-before-sweep",
  "report-intents",
  "selection-after-commit",
  "staff-non-sso-session-gate",
  "worker-tasks",
];

/** Every source file under src/ that is not a test, as a path relative to src, sorted. */
function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name),
    )
    .map((entry) => relative(SRC, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
}

/**
 * The string argument of every `declareExtensionSlot(...)` call in `text`, read
 * with TypeScript's own parser — a call written anywhere, not only as an
 * `export const`. A call whose argument is not a string literal throws: the
 * census cannot name a slot it cannot read.
 */
function declaredSlotIdsIn(text: string, file: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  // The names the function is called by in this file: its own, and any local
  // alias an import gave it (`import { declareExtensionSlot as d }`).
  const callNames = new Set(["declareExtensionSlot"]);
  for (const statement of source.statements) {
    const bindings = ts.isImportDeclaration(statement)
      ? statement.importClause?.namedBindings
      : undefined;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === "declareExtensionSlot") {
        callNames.add(element.name.text);
      }
    }
  }
  const ids: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      callNames.has(node.expression.text)
    ) {
      const [argument] = node.arguments;
      if (argument === undefined || !ts.isStringLiteral(argument)) {
        throw new Error(
          `${file}: declareExtensionSlot(...) takes a string literal id; a computed id is unreadable`,
        );
      }
      ids.push(argument.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return ids;
}

function isSlot(value: unknown): value is { id: string; key: symbol } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { key?: unknown }).key === "symbol"
  );
}

describe("every declared slot is published once, under its Symbol.for key", () => {
  it("the census of declareExtensionSlot calls is the pinned list of ids", () => {
    const files = sourceFiles();
    // Not vacuous: the walk reaches the legacy file and the per-kind directory.
    expect(files).toEqual(expect.arrayContaining(["slots.ts", "slots/metadata.ts", "index.ts"]));
    const declared = files
      .flatMap((file) => declaredSlotIdsIn(readFileSync(join(SRC, file), "utf8"), file))
      .sort();
    expect(declared).toEqual(DECLARED_SLOT_IDS);
  });

  it("the census reads a call wherever it is written and refuses a computed id", () => {
    expect(declaredSlotIdsIn('export const a = declareExtensionSlot("x");', "a.ts")).toEqual(["x"]);
    expect(declaredSlotIdsIn('const held = { slot: declareExtensionSlot("y") };', "b.ts")).toEqual([
      "y",
    ]);
    expect(
      declaredSlotIdsIn(
        'import { declareExtensionSlot as d } from "./slots/slot";\nexport const s = d("w");',
        "alias.ts",
      ),
    ).toEqual(["w"]);
    expect(() => declaredSlotIdsIn("declareExtensionSlot(`z`);", "c.ts")).toThrow(/computed id/);
    expect(() => declaredSlotIdsIn("declareExtensionSlot(name);", "d.ts")).toThrow(/computed id/);
  });

  it("the barrel publishes exactly one slot value per declared id, keyed by Symbol.for", async () => {
    const barrel: Record<string, unknown> = await import("./index");
    const published = Object.values(barrel).filter(isSlot);
    for (const id of DECLARED_SLOT_IDS) {
      const key = Symbol.for(`matchwire.edition.slot:${id}`);
      const matching = published.filter((slot) => slot.key === key);
      expect(matching, id).toHaveLength(1);
      expect(matching[0]?.id).toBe(id);
    }
    // And no slot value beyond the declared ones leaves through the barrel.
    expect(published.map((slot) => slot.id).sort()).toEqual(DECLARED_SLOT_IDS);
  });
});

describe("the barrel and the per-kind barrel hand out the same objects", () => {
  it("the host services' one function", async () => {
    const barrel = await import("./index");
    const perKind = await import("./slots/index");
    expect(barrel.createHostServices).toBe(perKind.createHostServices);
  });

  it("each bundle kind's slot", async () => {
    const barrel = await import("./index");
    const perKind = await import("./slots/index");
    expect(barrel.mcpToolBundleSlot).toBe(perKind.mcpToolBundleSlot);
    expect(barrel.workerTaskBundleSlot).toBe(perKind.workerTaskBundleSlot);
    expect(barrel.httpRouteBundleSlot).toBe(perKind.httpRouteBundleSlot);
    expect(barrel.notificationKindBundleSlot).toBe(perKind.notificationKindBundleSlot);
    expect(barrel.apiScopeBundleSlot).toBe(perKind.apiScopeBundleSlot);
  });

  it("the organization relationship gate's slot and its two readers", async () => {
    const barrel = await import("./index");
    const perKind = await import("./slots/index");
    expect(barrel.organizationRelationshipGateSlot).toBe(perKind.organizationRelationshipGateSlot);
    expect(barrel.acceptsNewRelationship).toBe(perKind.acceptsNewRelationship);
    expect(barrel.acceptsNewRelationshipForJobs).toBe(perKind.acceptsNewRelationshipForJobs);
  });

  it("the web route entry type comes with no slot", async () => {
    const barrel = await import("./index");
    expect(Object.keys(barrel).filter((name) => /webRoute/i.test(name))).toEqual([]);
  });

  it("the web catalog entry type comes with no slot", async () => {
    const barrel = await import("./index");
    const perKind = await import("./slots/index");
    // The per-kind barrel publishes the same type: this line fails to compile without it.
    const fromPerKind: import("./slots/index").WebCatalogContribution = {
      namespace: "testEeCatalog",
      locales: {},
    };
    const fromBarrel: PublicApi.WebCatalogContribution = fromPerKind;
    expect(fromBarrel.namespace).toBe("testEeCatalog");
    expect(Object.keys(barrel).filter((name) => /webCatalog/i.test(name))).toEqual([]);
    expect(Object.keys(perKind).filter((name) => /webCatalog/i.test(name))).toEqual([]);
  });

  it("the web fragment points and the id form, and neither declaring function", async () => {
    const barrel: Record<string, unknown> = await import("./index");
    const perKind = await import("./slots/index");
    // The per-kind barrel publishes the same entry type: this line fails to compile without it.
    const fromPerKind: import("./slots/index").WebFragmentContribution = {
      point: "test-ee.fragment",
      component: "/abs/test-ee-fragment.tsx",
    };
    const fromBarrel: PublicApi.WebFragmentContribution = fromPerKind;
    expect(fromBarrel.point).toBe("test-ee.fragment");
    expect(
      Object.keys(barrel)
        .filter((name) => /web_?fragment/i.test(name))
        .sort(),
    ).toEqual(["WEB_FRAGMENT_POINT_ID_FORM", "webFragmentPoints"]);
    // Each declared point is published under its own name, the same object the list holds.
    expect(barrel.styleguideSectionsPoint).toBe(perKind.styleguideSectionsPoint);
    expect(perKind.webFragmentPoints).toContain(perKind.styleguideSectionsPoint);
    expect(
      perKind.webFragmentPoints.filter((point) => !Object.values(barrel).includes(point)),
    ).toEqual([]);
    expect(barrel.webFragmentPoints).toBe(perKind.webFragmentPoints);
    expect(barrel.WEB_FRAGMENT_POINT_ID_FORM).toBe(perKind.WEB_FRAGMENT_POINT_ID_FORM);
    // Points are declared inside this package, like slots: the function is the per-kind barrel's alone.
    expect(typeof perKind.declareWebFragmentPoint).toBe("function");
    expect(typeof perKind.declareWebTextPoint).toBe("function");
    expect(Object.values(barrel)).not.toContain(perKind.declareWebFragmentPoint);
    expect(Object.values(barrel)).not.toContain(perKind.declareWebTextPoint);
    expect(Object.keys(barrel).filter((name) => /^declare/.test(name))).toEqual([]);
  });

  it("slots.ts itself owns no slot: it is the re-export of the per-kind files", async () => {
    const legacy: Record<string, unknown> = await import("./slots");
    const perKind: Record<string, unknown> = await import("./slots/index");
    const ownSlots = Object.keys(legacy)
      .filter((name) => isSlot(legacy[name]) && legacy[name] !== perKind[name])
      .sort();
    expect(ownSlots).toEqual([]);
    // The per-kind side is not empty, or the subtraction above proves nothing.
    expect(Object.keys(perKind).filter((name) => isSlot(perKind[name])).length).toBeGreaterThan(0);
  });

  it("slots.ts and the barrel hand out the same slot objects", async () => {
    const barrel = await import("./index");
    expect(barrel.editionMetadataSlot).toBe(editionMetadataSlot);
  });
});
