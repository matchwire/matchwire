import * as schema from "@matchwire/db";
import { STORED_FILE_COLUMNS } from "@matchwire/storage";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

/**
 * The nightly `storage:sweep_unnamed_files` deletes every stored file that no
 * column of `STORED_FILE_COLUMNS` names. This walk over the real schema asks
 * about each column whose name suggests a file, so that a new one cannot be
 * forgotten. A column with another name is caught where it is filled:
 * `uploadFile` takes a declared column only.
 */

/** A column whose name has one of these words, in the singular or the plural, may name a file. */
const FILE_WORDS = new Set(
  (
    "ref key url uri path file image photo picture logo icon avatar thumbnail " +
    "attachment document object storage upload media pdf"
  ).split(" "),
);

/** The SQL types that cannot hold a key. A type that is not here counts as one that can. */
const HOLDS_NO_TEXT =
  /^(uuid|boolean|integer|bigint|real|double precision|date|timestamp with time zone|vector\(\d+\))$/;

const OAUTH_ADDRESS = "an address that an OAuth client registered";
const SIGNING_KEY = "the id of a cryptographic key";
const PASSKEY = "the public half of a passkey";
const PROVIDER_IMAGE = "the picture's address at the sign-in provider";
const DEDUPE = "the identity of a notification, so that it is sent once";

/** Columns whose name suggests a file and that hold none, each with what it holds. */
const HOLDS_NO_FILE: Record<string, string> = {
  "candidate_auth_oauth_clients.backchannel_logout_uri": OAUTH_ADDRESS,
  "candidate_auth_oauth_clients.icon": OAUTH_ADDRESS,
  "candidate_auth_oauth_clients.jwks_uri": OAUTH_ADDRESS,
  "candidate_auth_oauth_clients.post_logout_redirect_uris": OAUTH_ADDRESS,
  "candidate_auth_oauth_clients.redirect_uris": OAUTH_ADDRESS,
  "candidate_auth_oauth_clients.uri": OAUTH_ADDRESS,
  "candidate_auth_oauth_resources.signing_key_id": SIGNING_KEY,
  "candidate_auth_passkeys.public_key": PASSKEY,
  "candidate_auth_users.image": PROVIDER_IMAGE,
  "employer_ask_responses.ref_key": "which question of a rule was answered",
  "legal_acceptances.document_kind": "which legal document was accepted",
  "legal_acceptances.document_url": "the public address of the legal document",
  "legal_acceptances.document_version": "the version of the legal document",
  "notification_dedupe.dedupe_key": DEDUPE,
  "notification_deliveries.dedupe_key": DEDUPE,
  "notification_deliveries.subject_ref": "the id of the record that a notification is about",
  "occupations.esco_uri": "the occupation's address in the ESCO dictionary",
  "person_webhook_endpoints.url": "the address that a person's webhook is sent to",
  "profile_import_sources.thumbnail_status": "how far the thumbnail is",
  "restricted.protected_attributes.consent_ref": "the id of a consent record",
  "staff_auth_oauth_clients.backchannel_logout_uri": OAUTH_ADDRESS,
  "staff_auth_oauth_clients.icon": OAUTH_ADDRESS,
  "staff_auth_oauth_clients.jwks_uri": OAUTH_ADDRESS,
  "staff_auth_oauth_clients.post_logout_redirect_uris": OAUTH_ADDRESS,
  "staff_auth_oauth_clients.redirect_uris": OAUTH_ADDRESS,
  "staff_auth_oauth_clients.uri": OAUTH_ADDRESS,
  "staff_auth_oauth_resources.signing_key_id": SIGNING_KEY,
  "staff_auth_passkeys.public_key": PASSKEY,
  "staff_auth_users.image": PROVIDER_IMAGE,
  "suggestion_dismissals.rule_key": "the kind of fact that a suggestion asked for",
  "suggestion_dismissals.source_ref": "the profile section that a suggestion asked for",
  "trusted_issuers.issuer_ref": "the public identifier of a credential's issuer",
  "verification_annotations.claim_path": "a place inside a profile",
  "verification_annotations.evidence_ref": "a reference to a credential",
};

/** Every column of the schema that can hold a key and whose name suggests a file. */
function columnsThatMayNameAFile(): string[] {
  return Object.values(schema)
    .filter((value) => is(value, PgTable))
    .flatMap((table) => {
      const { name, schema: schemaName, columns } = getTableConfig(table);
      const tableName = schemaName === undefined ? name : `${schemaName}.${name}`;
      return columns
        .filter((column) => !HOLDS_NO_TEXT.test(column.getSQLType()))
        .filter((column) =>
          column.name
            .toLowerCase()
            .split("_")
            .some((word) => FILE_WORDS.has(word) || FILE_WORDS.has(word.replace(/s$/, ""))),
        )
        .map((column) => `${tableName}.${column.name}`);
    });
}

describe("the columns that name a stored file", () => {
  const suspects = columnsThatMayNameAFile();
  const declared = new Set<string>(STORED_FILE_COLUMNS);

  it("declares every column whose name suggests a file, or says what else it holds", () => {
    const undecided = suspects.filter((name) => !declared.has(name) && !(name in HOLDS_NO_FILE));
    expect(
      undecided,
      "Does this column name a stored file? If it does, add it to STORED_FILE_COLUMNS in " +
        "packages/storage/src/stored-file-columns.ts. Otherwise the nightly " +
        "storage:sweep_unnamed_files deletes its files one day after their upload, for good. " +
        "If it holds something else, add it to HOLDS_NO_FILE in this test and say what.",
    ).toEqual([]);
  });

  it("keeps no line for a column that is gone or that is declared", () => {
    const stale = Object.keys(HOLDS_NO_FILE).filter(
      (name) => !suspects.includes(name) || declared.has(name),
    );
    expect(stale).toEqual([]);
  });
});
