// Contract tests for the initial-payload guard, over fixture builds in a
// directory this suite owns.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BANNED_IN_RESIDENT,
  closureFiles,
  judge,
  readBuild,
} from "./check-web-initial-payload.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-web-initial-payload.mjs");
const parent = mkdtempSync(join(tmpdir(), "mw-payload-check-"));
after(() => rmSync(parent, { recursive: true, force: true }));

const LIGHT = "apps/web/app/components/decision-refusal-text.ts";

/** A fixture build: `chunks` maps a chunk name to the modules it holds. */
function fixture(name, { rootModules = [LIGHT], extraRootChunk, signinChunk } = {}) {
  const buildDir = join(parent, name);
  const assets = join(buildDir, "client", "assets");
  mkdirSync(assets, { recursive: true });
  const chunks = {
    "assets/entry.js": { modules: ["apps/web/app/entry.client.tsx"], imports: [] },
    "assets/root.js": { modules: ["apps/web/app/root.tsx"], imports: ["assets/shared.js"] },
    "assets/shared.js": { modules: rootModules, imports: [] },
    "assets/signin.js": { modules: ["apps/web/app/routes/signin.tsx"], imports: [] },
    "assets/org-signup.js": { modules: ["apps/web/app/routes/org-signup.tsx"], imports: [] },
  };
  const rootImports = ["/assets/shared.js"];
  if (extraRootChunk !== undefined) {
    chunks["assets/extra.js"] = { modules: extraRootChunk, imports: [] };
    rootImports.push("/assets/extra.js");
  }
  const signinImports = [];
  if (signinChunk !== undefined) {
    chunks["assets/banner.js"] = { modules: signinChunk, imports: [] };
    signinImports.push("/assets/banner.js");
  }
  const manifest = {
    entry: { module: "/assets/entry.js", imports: [], css: [] },
    routes: {
      root: {
        id: "root",
        module: "/assets/root.js",
        imports: rootImports,
        css: ["/assets/root.css"],
      },
      "routes/signin": {
        id: "routes/signin",
        module: "/assets/signin.js",
        imports: signinImports,
      },
      "routes/org-signup": {
        id: "routes/org-signup",
        module: "/assets/org-signup.js",
        imports: [],
      },
    },
  };
  writeFileSync(
    join(assets, "manifest-abc123.js"),
    `window.__reactRouterManifest=${JSON.stringify(manifest)};`,
  );
  writeFileSync(join(buildDir, "payload-graph.json"), JSON.stringify({ chunks }));
  return buildDir;
}

function run(buildDir) {
  return spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, MW_PAYLOAD_CHECK_BUILD: buildDir },
    encoding: "utf8",
  });
}

describe("check-web-initial-payload", () => {
  it("passes a build whose root closure holds only light modules", () => {
    const result = run(fixture("clean"));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /payload:check OK/);
  });

  for (const [label, id] of [
    ["zod", "node_modules/.pnpm/zod@4.4.3/node_modules/zod/v4/core/core.js"],
    ["the schema main entry", "packages/schema/dist/index.js"],
    ["the candidate decision card", "apps/web/app/components/decision-card.tsx"],
    ["the employer decision card", "apps/web/app/components/employer-decision-card.tsx"],
    ["the availability calendar", "apps/web/app/components/availability-calendar.tsx"],
    ["the room's hands card", "apps/web/app/components/candidate-room/hands-card.tsx"],
  ]) {
    it(`fails when ${label} is in the root closure`, () => {
      const result = run(
        fixture(`banned-${label.replaceAll(" ", "-")}`, { rootModules: [LIGHT, id] }),
      );
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(id), result.stderr);
    });
  }

  it("reads a banned module from any chunk the root imports, whatever the chunk is called", () => {
    const result = run(
      fixture("banned-elsewhere", {
        extraRootChunk: ["node_modules/.pnpm/zod@4.4.3/node_modules/zod/v4/classic/schemas.js"],
      }),
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /extra\.js/);
  });

  it("allows the schema's import-free entries and the light refusal module", () => {
    const allowed = [
      "packages/schema/dist/locale.js",
      "packages/schema/dist/string-limits.js",
      "packages/schema/dist/chunk-ABCDEFGH.js",
      LIGHT,
      "apps/web/app/components/decision-undo-sender.tsx",
      "apps/web/app/components/decision-toast-copy.ts",
    ];
    for (const id of allowed) {
      assert.deepEqual(
        BANNED_IN_RESIDENT.filter((rule) => rule.test(id)).map((rule) => rule.name),
        [],
        id,
      );
    }
  });

  it("fails an entrance whose closure holds a focus hand, and names the entrance and the module", () => {
    const ui = "apps/web/app/components/ui";
    for (const hand of [
      "overlay-close-focus.ts",
      "overlay-open-focus-delay.ts",
      "overlay-open-focus.ts",
      "answer-leave-focus.ts",
    ]) {
      const result = run(
        fixture(`entrance-${hand}`, { signinChunk: [`${ui}/banner.tsx`, `${ui}/${hand}`] }),
      );
      assert.equal(result.status, 1, hand);
      assert.ok(result.stderr.includes(`${ui}/${hand} is in the closure of routes/signin`), hand);
      assert.doesNotMatch(result.stderr, /routes\/org-signup/);
    }
    const state = run(
      fixture("entrance-state", { signinChunk: [`${ui}/banner.tsx`, `${ui}/overlay-closing.ts`] }),
    );
    assert.equal(state.status, 0, state.stderr);
  });

  it("counts a file once when the entry, the root and the route all import it", () => {
    const { manifest } = readBuild(fixture("dedupe"));
    manifest.routes["routes/signin"].imports = ["/assets/shared.js"];
    const files = closureFiles(manifest, ["root", "routes/signin"]);
    assert.equal(files.filter((file) => file === "/assets/shared.js").length, 1);
  });

  it("fails when a script loaded first is missing from the build record, and names it", () => {
    const build = readBuild(fixture("missing-record"));
    delete build.graph.chunks["assets/shared.js"];
    assert.throws(() => judge(build), /\/assets\/shared\.js is loaded first/);
    build.graph.chunks = {};
    assert.throws(() => judge(build), /the build record does not hold it/);
  });

  it("fails when the recorded chunks of the root closure hold no modules", () => {
    const build = readBuild(fixture("empty-record"));
    for (const chunk of Object.values(build.graph.chunks)) chunk.modules = [];
    assert.ok(judge(build).problems.some((problem) => problem.includes("holds no modules")));
  });

  it("reads the manifest the server build names when an earlier build left its own behind", () => {
    const buildDir = fixture("stale-manifest");
    const assets = join(buildDir, "client", "assets");
    writeFileSync(join(assets, "manifest-0ld0ld0l.js"), "window.__reactRouterManifest={broken");
    assert.equal(run(buildDir).status, 2);
    mkdirSync(join(buildDir, "server"), { recursive: true });
    writeFileSync(
      join(buildDir, "server", "index.js"),
      'const url = "/assets/manifest-abc123.js";',
    );
    const result = run(buildDir);
    assert.equal(result.status, 0, result.stderr);
  });

  it("exits 2 and names the build command when there is no build", () => {
    const result = run(join(parent, "absent"));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /turbo run build --filter=@matchwire\/web/);
  });

  it("fails when an entrance route left the manifest", () => {
    const build = readBuild(fixture("renamed"));
    delete build.manifest.routes["routes/org-signup"];
    assert.throws(() => judge(build), /routes\/org-signup/);
  });
});
