import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

// The late states' sweep reads two harness sources and walks their syntax: no world and no
// database, so it runs in the unit lane beside its integration file.

const STATE_TABLES = [
  ["interview_slots", "interviewSlots"],
  ["disclosure_policy_records", "disclosurePolicyRecords"],
  ["consent_records", "consentRecords"],
  ["contact_share_records", "contactShareRecords"],
  ["candidacies", "candidacies"],
] as const;
/**
 * Every handle a source holds on the tables the late states are made of: a string naming one
 * (as SQL or as a drizzle key, in any spelling a query can be assembled from) and the drizzle
 * table object itself. Reading the rows goes through the tests, never the fixture.
 */
function stateTableHandles(source: string) {
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    const text =
      ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) ? node.text : undefined;
    for (const [table, object] of STATE_TABLES) {
      if (text !== undefined && new RegExp(`\\b(?:${table}|${object})\\b`, "i").test(text))
        found.push(table);
      if (ts.isIdentifier(node) && node.text === object) found.push(table);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}
/** What a source takes from the database package, statically or not: `module:name`. */
function databaseImports(source: string) {
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const fromDatabase = (node: ts.Node | undefined) =>
    node !== undefined && ts.isStringLiteralLike(node) && node.text.startsWith("@matchwire/db")
      ? node.text
      : undefined;
  const visit = (node: ts.Node) => {
    const module = ts.isImportDeclaration(node) ? fromDatabase(node.moduleSpecifier) : undefined;
    const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : undefined;
    if (module !== undefined)
      if (bindings && ts.isNamedImports(bindings))
        for (const element of bindings.elements)
          found.push(`${module}:${(element.propertyName ?? element.name).text}`);
      else found.push(`${module}:*`);
    if (ts.isCallExpression(node)) {
      const dynamic =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require");
      const target = dynamic ? fromDatabase(node.arguments[0]) : undefined;
      if (target !== undefined) found.push(`${target}:*`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found.sort();
}
const fixtureSource = (file: string) =>
  readFileSync(fileURLToPath(new URL(`./testing/${file}`, import.meta.url)), "utf8");
// Read during collection to keep filesystem latency outside each test's timeout.
const FIXTURE_SOURCE = fixtureSource("quality-fixture.ts");
const PARTY_WORLD_SOURCE = fixtureSource("quality-party-world.ts");

it("builds the late states through tool calls alone: the fixture holds no handle on their tables", () => {
  for (const source of [FIXTURE_SOURCE, PARTY_WORLD_SOURCE])
    expect(stateTableHandles(source)).toEqual([]);
  // A writer of those tables is reachable only through an import, so the imports are pinned.
  expect(databaseImports(FIXTURE_SOURCE)).toEqual(
    [
      ..."candidateAuthOauthAccessTokens candidateAuthOauthClients candidateAuthUsers staffAuthOauthAccessTokens staffAuthOauthClients staffAuthUsers createOrganization addOrgMember persons createCandidateProfile saveCandidateProfileSections createJobPosting publishJobPosting saveJobPeople setJobAssigneeOnly hashOAuthToken createPersonWebhookEndpoint startPhoneVerification verifyPhoneCode"
        .split(" ")
        .map((name) => `@matchwire/db:${name}`),
      "@matchwire/db/testing:first",
      "@matchwire/db/testing:TestDb",
    ].sort(),
  );
  expect(databaseImports(PARTY_WORLD_SOURCE)).toEqual([
    "@matchwire/db/testing:TestDb",
    "@matchwire/db/testing:createTestDb",
    "@matchwire/db:hashOAuthToken",
  ]);
  // Planted handles, one per spelling a direct write could take.
  for (const [table, object] of STATE_TABLES)
    for (const planted of [
      `await pool.query("UPDATE ${table} SET starts_at = now()");`,
      `await pool.query(\`insert into ${table} (id) values (\${id})\`);`,
      `await pool.query('UPDATE public.${table} SET x = 1');`,
      `await pool.query('UPDATE "public"."${table}" SET x = 1');`,
      `await pool.query("UPDATE ONLY ${table} SET x = 1");`,
      `await pool.query("UPDATE " + "${table}" + " SET x = 1");`,
      `const name = "${table}"; await pool.query(\`DELETE FROM \${name}\`);`,
      `await db.insert(${object}).values(row);`,
      `await db.insert(schema["${object}"]).values(row);`,
    ])
      expect(stateTableHandles(planted)).toContain(table);
  for (const planted of [
    'import { proposeConversationInterviewSlot } from "@matchwire/db";',
    'import * as db from "@matchwire/db";',
    'const db = await import("@matchwire/db");',
  ])
    expect(databaseImports(planted)).not.toEqual([]);
  // A writer renamed to a pinned name is recorded by the name it is exported under.
  expect(
    databaseImports('import { proposeInterviewSlot as hashOAuthToken } from "@matchwire/db";'),
  ).toEqual(["@matchwire/db:proposeInterviewSlot"]);
  expect(stateTableHandles('await pool.query("SELECT id FROM persons");')).toEqual([]);
});
