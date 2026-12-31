import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { docsOrigin } from "../lib/i18n.ts";
import * as docs from "../lib/official-entity.ts";

// The docs app takes no workspace dependency (its contracts arrive through
// scripts/sync-*.mjs), so lib/official-entity.ts is a COPY of the web module.
// Identity is pinned here byte for byte; the graph the copy therefore builds is
// held by apps/web/app/official-entity.test.ts. What only the docs side has is
// held here: its WebSite `@id` is the docs origin's, and the legal name, which
// arrives as `MW_OFFICIAL_LEGAL_NAME`, is left out when the variable is unset
// (the web test sets it blank).

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS_COPY = join(HERE, "../lib/official-entity.ts");
const WEB_ORIGINAL = join(HERE, "../../web/app/official-entity.ts");
/** Run `fn` with `MW_OFFICIAL_LEGAL_NAME` set to `value` (undefined = unset), restoring the shell's value after. */
function withLegalName(value, fn) {
  const previous = process.env.MW_OFFICIAL_LEGAL_NAME;
  if (value === undefined) delete process.env.MW_OFFICIAL_LEGAL_NAME;
  else process.env.MW_OFFICIAL_LEGAL_NAME = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.MW_OFFICIAL_LEGAL_NAME;
    else process.env.MW_OFFICIAL_LEGAL_NAME = previous;
  }
}

test("lib/official-entity.ts is byte-identical to the web module, and neither tree holds an operator data file", () => {
  assert.equal(readFileSync(DOCS_COPY, "utf8"), readFileSync(WEB_ORIGINAL, "utf8"));
  assert.equal(existsSync(join(HERE, "../lib/official-operator.json")), false);
  assert.equal(existsSync(join(HERE, "../../web/app/official-operator.json")), false);
});

test("the docs WebSite @id is the docs origin's, and an unset legal name leaves no legalName key", () => {
  assert.equal(docs.DOCS_WEBSITE_ID, `${docsOrigin}/#website`);
  withLegalName(undefined, () => {
    const [organization] = docs.officialEntityGraph("docs")["@graph"];
    assert.deepEqual(Object.keys(organization), [
      "@type",
      "@id",
      "name",
      "url",
      "logo",
      "email",
      "sameAs",
    ]);
  });
});
