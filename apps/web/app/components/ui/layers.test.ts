import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { LAYER } from "./layers";

/**
 * The stacking-order guard (D-240). The numbers themselves are pinned in
 * order; the walk below is what keeps the next `fixed z-60` from being
 * spelled outside `layers.ts`. Completeness belongs to the walk, never to a
 * grep: it reads every production source under `apps/web/app` with the
 * TypeScript parser, so a quote inside a comment cannot open a phantom
 * literal. Its unit of judgement is ONE CLASS EXPRESSION, not one string:
 * every literal under a JSX `className={…}` or inside a `cn()` / `clsx()`
 * call — template spans, both arms of a ternary, every argument — is read as
 * one group, so `cn("z-30 …", narrow ? "fixed …" : "absolute …")` is the
 * same pair as `"fixed … z-30"`. A literal that reaches a class expression
 * through a variable is outside the walk's reach (stated, not closed). The
 * planted cases below are the spelling check — a guard whose only evidence
 * is `toEqual([])` has never been seen to fire.
 */

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Files the walk leaves out: the constant's own home and the tests. */
const EXCLUDED = {
  /** Relative to the walked root. */
  files: ["components/ui/layers.ts"],
  pattern: /\.test\.tsx?$/,
} as const;

/** Calls whose arguments compose one class list. */
const CLASS_CALLS = ["cn", "clsx", "twMerge"] as const;

const Z_TOKEN = /^z-\d+$/;
const PORTAL_MARK = /Primitive\.Portal|\.Portal>/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(path));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

function isClassCall(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    (CLASS_CALLS as readonly string[]).includes(node.expression.text)
  );
}

function isClassNameAttribute(node: ts.Node): node is ts.JsxAttribute {
  return ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === "className";
}

/** Every string-shaped literal's text below `node`, template spans joined. */
function literalsBelow(node: ts.Node): string[] {
  const texts: string[] = [];
  const visit = (child: ts.Node): void => {
    if (ts.isStringLiteral(child) || ts.isNoSubstitutionTemplateLiteral(child)) {
      texts.push(child.text);
    } else if (ts.isTemplateExpression(child)) {
      texts.push(
        [child.head.text, ...child.templateSpans.map((span) => span.literal.text)].join(" "),
      );
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return texts;
}

/**
 * The class groups of one source: each `className={…}` attribute and each
 * `cn()`-style call is one group holding every literal beneath it; a literal
 * outside both is a group of its own.
 */
function classGroups(source: string, fileName: string): string[] {
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const groups: string[] = [];
  const visit = (node: ts.Node): void => {
    if (isClassNameAttribute(node) || isClassCall(node)) {
      groups.push(literalsBelow(node).join(" "));
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      groups.push(node.text);
    } else if (ts.isTemplateExpression(node)) {
      groups.push(
        [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" "),
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return groups;
}

export type LayerViolation = { file: string; literal: string; reason: "fixed" | "portal" };

/**
 * Walk `root` and return every hard-coded z-index on a viewport face: a
 * class group pairing a bare `fixed` with a `z-<n>`, or any `z-<n>` group in
 * a file that renders a Radix `Portal`. `focus:fixed` is a variant, not a
 * bare token, and an in-flow `sticky z-10` band is exempt even inside a
 * Portal file — both pass.
 */
export function findHardCodedLayers(root: string): LayerViolation[] {
  const violations: LayerViolation[] = [];
  for (const path of sourceFiles(root)) {
    const file = relative(root, path);
    if (EXCLUDED.pattern.test(file) || (EXCLUDED.files as readonly string[]).includes(file)) {
      continue;
    }
    const source = readFileSync(path, "utf8");
    const rendersPortal = PORTAL_MARK.test(source);
    for (const literal of classGroups(source, path)) {
      const tokens = literal.split(/\s+/);
      const hasZ = tokens.some((token) => Z_TOKEN.test(token));
      // A `sticky` group is an in-flow band (the table's in-flow band
      // row): it scrolls with its container and never meets a portaled face,
      // so the SlideOver header band may live in the Portal file as a string.
      if (!hasZ || tokens.includes("sticky")) continue;
      if (tokens.includes("fixed")) {
        violations.push({ file, literal, reason: "fixed" });
      } else if (rendersPortal) {
        violations.push({ file, literal, reason: "portal" });
      }
    }
  }
  return violations;
}

// Read during collection so filesystem latency stays outside each test's timeout.
const REAL_TREE = findHardCodedLayers(appDir);

function zNumber(cls: string): number {
  const match = cls.match(/^z-(\d+)$/);
  if (match === null) throw new Error(`not a bare z utility: ${cls}`);
  return Number(match[1]);
}

describe("LAYER", () => {
  it("orders toast above layer above scrim above shell above float", () => {
    expect(zNumber(LAYER.toast)).toBeGreaterThan(zNumber(LAYER.layer));
    expect(zNumber(LAYER.layer)).toBeGreaterThan(zNumber(LAYER.scrim));
    expect(zNumber(LAYER.scrim)).toBeGreaterThan(zNumber(LAYER.shell));
    expect(zNumber(LAYER.shell)).toBeGreaterThan(zNumber(LAYER.float));
  });

  it("has exactly the five named layers", () => {
    expect(Object.keys(LAYER).sort()).toEqual(["float", "layer", "scrim", "shell", "toast"]);
  });
});

describe("hard-coded layer walk", () => {
  it("walks everything but the constant's home and the tests", () => {
    expect(EXCLUDED).toEqual({ files: ["components/ui/layers.ts"], pattern: /\.test\.tsx?$/ });
    expect(CLASS_CALLS).toEqual(["cn", "clsx", "twMerge"]);
  });

  it("finds no hard-coded z on a fixed or portaled face under apps/web/app", () => {
    expect(REAL_TREE).toEqual([]);
  });

  describe("planted sources", () => {
    const parents: string[] = [];
    afterEach(() => {
      for (const parent of parents.splice(0)) rmSync(parent, { recursive: true, force: true });
    });

    function plant(files: Record<string, string>): string {
      const parent = mkdtempSync(join(tmpdir(), "mw-layers-walk-"));
      parents.push(parent);
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(parent, name)), { recursive: true });
        writeFileSync(join(parent, name), text);
      }
      return parent;
    }

    it("names a fixed face spelling its own z", () => {
      const parent = plant({
        "components/face.tsx":
          'export const Face = () => <div className="fixed inset-0 z-50" />;\n',
      });
      expect(findHardCodedLayers(parent)).toEqual([
        { file: "components/face.tsx", literal: "fixed inset-0 z-50", reason: "fixed" },
      ]);
    });

    it("reads a template literal as one literal, spans joined", () => {
      const parent = plant({
        "veil.tsx":
          "export const Veil = ({ on }: { on: boolean }) => <div className={`fixed inset-0 z-50 ${on ? 'a' : 'b'}`} />;\n",
      });
      expect(findHardCodedLayers(parent)).toEqual([
        { file: "veil.tsx", literal: "fixed inset-0 z-50   a b", reason: "fixed" },
      ]);
    });

    it("names a pair split by an expression inside one template literal", () => {
      const parent = plant({
        "split.tsx":
          "export const Split = ({ on }: { on: boolean }) => <div className={`fixed inset-0 ${on ? 'a' : 'b'} z-50`} />;\n",
      });
      expect(findHardCodedLayers(parent)).toEqual([
        { file: "split.tsx", literal: "fixed inset-0   z-50 a b", reason: "fixed" },
      ]);
    });

    it("names a pair split across cn() arguments and a ternary arm", () => {
      const parent = plant({
        "sheet.tsx": [
          'import { cn } from "./ui/cn";',
          "export const shell = (narrow: boolean) =>",
          '  cn("z-50 border", narrow ? "fixed inset-x-0 bottom-0" : "absolute");',
          "export const Face = ({ on }: { on: boolean }) => (",
          '  <div className={clsx("z-40", { "fixed inset-0": on })} />',
          ");",
          "",
        ].join("\n"),
      });
      expect(findHardCodedLayers(parent)).toEqual([
        {
          file: "sheet.tsx",
          literal: "z-50 border fixed inset-x-0 bottom-0 absolute",
          reason: "fixed",
        },
        { file: "sheet.tsx", literal: "z-40 fixed inset-0", reason: "fixed" },
      ]);
    });

    it("names a z literal inside a file that renders a Portal, but not its sticky band", () => {
      const parent = plant({
        "components/ui/menu.tsx": [
          'import { Menu as MenuPrimitive } from "radix-ui";',
          "export const Content = () => (",
          "  <MenuPrimitive.Portal>",
          '    <MenuPrimitive.Content className="z-50 rounded-input">',
          '      <header className="sticky top-0 z-10 flex" />',
          "    </MenuPrimitive.Content>",
          "  </MenuPrimitive.Portal>",
          ");",
          "",
        ].join("\n"),
      });
      expect(findHardCodedLayers(parent)).toEqual([
        { file: "components/ui/menu.tsx", literal: "z-50 rounded-input", reason: "portal" },
      ]);
    });

    it("passes a variant-prefixed skip link, in-flow bands, a sticky cn() band and a comment", () => {
      const parent = plant({
        "shell.tsx": [
          "/** the header is 'fixed' in spirit — \"fixed inset-0 z-50\" lives in a comment */",
          "export const Shell = () => (",
          "  <>",
          '    <a className="sr-only focus:fixed focus:z-50" href="#main" />',
          '    <header className="sticky top-0 z-30" />',
          '    <footer className="sticky bottom-0 z-10" />',
          '    <div className={cn("sticky top-0 z-10", open ? "border-b" : undefined)} />',
          "  </>",
          ");",
          "",
        ].join("\n"),
        "layers.test.ts": 'export const x = "fixed inset-0 z-50";\n',
        "components/ui/layers.ts": 'export const LAYER = { toast: "z-60" };\n',
      });
      expect(findHardCodedLayers(parent)).toEqual([]);
    });
  });
});
