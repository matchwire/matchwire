import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const COMPONENTS = join(dirname(fileURLToPath(import.meta.url)), "..", "components");

test("imports the generated lockup geometry without hardcoded coordinates", () => {
  const source = readFileSync(join(COMPONENTS, "matchwire-lockup.tsx"), "utf8");
  assert.ok(source.includes('from "./brand-geometry.generated"'));
  assert.ok(!source.includes('d="M'), "no inline path d literals");
  assert.ok(!source.includes("M7 31"), "no inline symbol path literal");
  assert.ok(!source.includes('viewBox="3.8'), "no inline viewBox literal");
});
