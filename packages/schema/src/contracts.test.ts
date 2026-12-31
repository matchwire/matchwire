import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { companyProfileSchema } from "./company-profile";
import { candidateEvaluationSchema } from "./evaluation";
import { candidateProfileSchema } from "./candidate";
import { anonymousCandidateProfileSchema } from "./disclosure";
import { employmentSchema } from "./employment";
import { jobPostingSchema } from "./job";
import { candidateSearchFacetsSchema } from "./candidate-facets";
import { jobSearchFacetsSchema, jobSearchHitSchema } from "./job-search";
import { matchDegradationSchema, matchProposalSchema } from "./match";
import { openThreadInputSchema, postMessageInputSchema } from "./messaging";
import { notificationEventSchema } from "./notification";
import { talentPoolEntrySchema, talentPoolMemberEntrySchema } from "./talent-pool";
import {
  ANONYMOUS_CANDIDATE_PROFILE_SCHEMA_ID,
  CANDIDATE_EVALUATION_SCHEMA_ID,
  CANDIDATE_PROFILE_SCHEMA_ID,
  CANDIDATE_SEARCH_FACETS_SCHEMA_ID,
  COMPANY_PROFILE_SCHEMA_ID,
  EMPLOYMENT_SCHEMA_ID,
  JOB_POSTING_SCHEMA_ID,
  JOB_SEARCH_FACETS_SCHEMA_ID,
  JOB_SEARCH_HIT_SCHEMA_ID,
  MATCH_DEGRADATION_SCHEMA_ID,
  MATCH_PROPOSAL_SCHEMA_ID,
  NOTIFICATION_EVENT_SCHEMA_ID,
  OPEN_THREAD_INPUT_SCHEMA_ID,
  POST_MESSAGE_INPUT_SCHEMA_ID,
  TALENT_POOL_ENTRY_SCHEMA_ID,
  TALENT_POOL_MEMBER_ENTRY_SCHEMA_ID,
} from "./version";

/**
 * Additive-only guard (Parallel Change, ADR-0065): the committed JSON Schema
 * snapshots under `contracts/` must match `z.toJSONSchema()` output
 * byte-for-byte — drift in either direction fails. After an intentional,
 * additive change (new OPTIONAL field, minor version bump) regenerate with
 * `pnpm --filter @matchwire/schema exec vitest run -u` and review the diff: a snapshot
 * diff that removes a field, adds a REQUIRED field, or tightens a type is a
 * breaking change and is not allowed within a major.
 */

const render = (id: string, schema: z.ZodType) =>
  `${JSON.stringify({ $id: id, ...z.toJSONSchema(schema, { unrepresentable: "any" }) }, null, 2)}\n`;

const contractsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "contracts");

/**
 * Byte-freeze guard for retired majors (ADR-0065): these snapshots are no
 * longer rendered from any Zod schema — the schemas moved to a later major —
 * but their `$id` URIs are irreversible and stay served, so the files are
 * frozen bytes, never regenerated. The pinned SHA-256 makes any change (a
 * stray `vitest -u` included) a failing test. The frozen major is read from
 * the file name (`<contract>.v<major>.schema.json`) so one table freezes
 * every retired major.
 */
const FROZEN_SNAPSHOTS: Readonly<Record<string, string>> = {
  "company-profile.v1.schema.json":
    "2bac6fd37868497917ba6390124dd8bfb773de09f6712fb2b56fcc6348b7fe18",
  "candidate-profile.v1.schema.json":
    "da360edafcde268dc38ddff565017bf2480e0ee4d408ccf743b0d51788aabf9f",
  "anonymous-candidate-profile.v1.schema.json":
    "0bb2dc0bd9797fe9d5b463a3bfdc88407752bfada6bef6129ec2c1c1b36839cd",
  "match-proposal.v1.schema.json":
    "7e98af8a27520d0e5814652061c46bc6d27a5a9b201ad3ae5fd6442c8761fcb0",
  "open-thread-input.v1.schema.json":
    "1b966244ff85f2574d26b50e68977e54559668098e2d510440b8b8d4bf63c08f",
  "notification-event.v1.schema.json":
    "902ed70be8f18b6ba68e6c06237523d2c322eaa7d760617fab64fd3d29c52cae",
  "notification-event.v2.schema.json":
    "94ac9b7213fdb1ac7c3b050a1b096c057ca75baf07f013a585d0ff48cc7e546c",
  "notification-event.v3.schema.json":
    "40cb62d8b3ee8c277dc879ee655d4001b3a35e58379a1ca33dccad81d1d454cc",
  "notification-event.v4.schema.json":
    "106900398e10ed6b27e3bb8322896e1f95e14731ba94fbdffdfe052cbe6f889f",
  "post-message-input.v1.schema.json":
    "09ae27db0927d70b518d59d5a7660eb764ef899333f04b23fff29f4a7975e453",
  "talent-pool-entry.v1.schema.json":
    "889bb1670e7fcc61e300a993611445e281035c7e71b5eb5740bbb687dc0d3d5b",
  "talent-pool-member-entry.v1.schema.json":
    "9d8eff4a71d669dc2b8bfedf24a66c5c6dd442a893be3e75931e99c1c602245f",
  "employment.v1.schema.json": "6c03992735e20216b0b1122f835324b5c0b8b80b15b31c77ba2ccd502d6a860c",
  "employment.v2.schema.json": "4ceb9f508de9863d12fa343474f9e98bd3b26bb38e76f1f70b0dba4685ab32a0",
  "talent-pool-member-entry.v2.schema.json":
    "51e85728bd4eac51b2a5585450b3d89d9263a47d42a1186bc68f99f03d5e692b",
  "candidate-profile.v2.schema.json":
    "d2f1f086e4467a9504702b1c9a877dbaa70d3121216cb1d7e64cae1b35423763",
  "anonymous-candidate-profile.v2.schema.json":
    "5ab709fffc5702a7f706397ee90f0ebb3966af3d0cd314b93fee83886b2c8ff8",
  "match-proposal.v2.schema.json":
    "f75f2f2b07dbe3f48f3b493f2bbf783a8c9b803a039c9a5a70d4a61b60477adc",
  "candidate-search-facets.v1.schema.json":
    "2929fc9d184b03148d8b1f3a101cde84a8aa98a72aefe987a02556a8639e914e",
  "job-posting.v1.schema.json": "e1e6d8f50500030175f1ef181001f45a8f74c141b2c1b9205995c08255bd04e6",
  "job-search-hit.v1.schema.json":
    "65d9db0dfb4bf92079103280b1c473accdb6035c0aa63fe31d2116e1ebd7847c",
  "match-proposal.v3.schema.json":
    "a97dc768551fdb65179659e2d15e85f3a993e8440482da098151513e8939c4c1",
  "candidate-profile.v3.schema.json":
    "a182a6ea5ffbdc812bc9187c8559c320ea0d0ff636c5b717eb1213a1f7b527d2",
  "job-posting.v2.schema.json": "67585c3aef107080161a1384b8d315edc2b5719e2c1176d1b886a98cc94440cc",
  "anonymous-candidate-profile.v3.schema.json":
    "db28f9313ca9364f9735607905ec04c0121d82c98f8f6421781b99398a3ba046",
  "match-proposal.v4.schema.json":
    "bd9643106c3beb0236ab8079033c30e962bb670a76356984cd81d05437915720",
  "job-search-hit.v2.schema.json":
    "b73872d5d0a7ff8b3bfff4b00882d15339f81f51fa1cf19da3fcd71972ad1a71",
};

const SNAPSHOT_FILE_PATTERN = /^(?<contract>[a-z0-9-]+)\.v(?<major>[1-9]\d*)\.schema\.json$/;

function pinOccupationElement(
  items: object & Record<"properties", unknown>,
  elementKeySets: string[][],
  file: string,
) {
  const element = items as {
    properties: Record<string, { format?: string }>;
    required?: string[];
    additionalProperties?: boolean;
  };
  elementKeySets.push(Object.keys(element.properties).sort());
  // The element is closed, its number is required and a uuid —
  // the three ways a looser element could still pass the key set.
  expect(element.additionalProperties, `${file}: open element`).toBe(false);
  expect(element.required, `${file}: id optional`).toContain("id");
  expect(element.properties.id?.format, `${file}: id format`).toBe("uuid");
}

describe("frozen retired-major snapshots", () => {
  it.each(Object.entries(FROZEN_SNAPSHOTS))(
    "%s stays byte-identical to the pinned hash",
    (file, sha256) => {
      const bytes = readFileSync(join(contractsDir, file));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
    },
  );

  it.each(Object.keys(FROZEN_SNAPSHOTS))(
    "%s keeps the $id of the major its file name carries",
    (file) => {
      const match = SNAPSHOT_FILE_PATTERN.exec(file)?.groups;
      expect(match).toBeDefined();
      const { $id } = JSON.parse(readFileSync(join(contractsDir, file), "utf8")) as { $id: string };
      expect($id).toBe(`https://matchwire.dev/schema/${match?.contract}/${match?.major}`);
    },
  );

  it.each([
    "candidate-profile.v4.schema.json",
    "anonymous-candidate-profile.v4.schema.json",
    "match-proposal.v5.schema.json",
    "talent-pool-member-entry.v3.schema.json",
    "candidate-search-facets.v2.schema.json",
  ])("%s spells none of the retired candidate-profile keys", (file) => {
    const text = readFileSync(join(contractsDir, file), "utf8");
    for (const retired of [
      '"desiredSalary"',
      '"cefr"',
      '"jlpt"',
      "open_to_side_job",
      '"desiredSalaryMin"',
      '"desiredSalaryMax"',
    ]) {
      expect(text, `${file} carries ${retired}`).not.toContain(retired);
    }
  });

  /**
   * How many occupation arrays each live document embeds: the profile and
   * the posting one each, the hit the posting's, the proposal the profile's
   * (both disclosure arms) and the posting's. A walk that finds fewer has
   * lost one to a rename.
   */
  const OCCUPATION_ARRAYS_PER_CONTRACT: Readonly<Record<string, number>> = {
    "candidate-profile.v4.schema.json": 1,
    "anonymous-candidate-profile.v4.schema.json": 1,
    "job-posting.v3.schema.json": 1,
    "job-search-hit.v3.schema.json": 1,
    "match-proposal.v5.schema.json": 3,
  };

  it.each(Object.keys(OCCUPATION_ARRAYS_PER_CONTRACT))(
    "%s carries the occupation reference { id, name } and no two-state entry",
    (file) => {
      // The pin is the SHAPE: every `desiredOccupations` / `occupations` array
      // element is exactly the { id, name } object (so neither the retired
      // discriminator nor the job-side `provenance` can hide in it), the walk
      // finds exactly as many such arrays as the document embeds (a rename
      // cannot slip past), an element without `properties` (an `anyOf` of two
      // states, say) is a sentinel that fails, and no `const` or `enum` of the
      // two-state words survives anywhere in the document. A bare word pin
      // cannot serve: the candidate side legitimately spells `provenance` on
      // its claims and "verbatim" in its skill prose.
      const document: unknown = JSON.parse(readFileSync(join(contractsDir, file), "utf8"));
      const elementKeySets: string[][] = [];
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const entry of node) walk(entry);
          return;
        }
        if (node === null || typeof node !== "object") return;
        for (const [key, value] of Object.entries(node)) {
          if (key === "const" && typeof value === "string")
            expect(value, `${file} carries const ${value}`).not.toMatch(/^(canonical|verbatim)$/);
          if (key === "enum" && Array.isArray(value))
            for (const member of value)
              if (typeof member === "string")
                expect(member, `${file} carries enum member ${member}`).not.toMatch(
                  /^(canonical|verbatim)$/,
                );
          const isOccupationArray =
            (key === "desiredOccupations" || key === "occupations") &&
            value !== null &&
            typeof value === "object" &&
            "items" in value;
          if (isOccupationArray) {
            const items = (value as { items: unknown }).items;
            if (items !== null && typeof items === "object" && "properties" in items) {
              pinOccupationElement(items, elementKeySets, file);
            } else {
              elementKeySets.push(["<element without properties>"]);
            }
          }
          walk(value);
        }
      };
      walk(document);
      expect(elementKeySets.length).toBe(OCCUPATION_ARRAYS_PER_CONTRACT[file]);
      for (const keys of elementKeySets) expect(keys).toEqual(["id", "name"]);
    },
  );

  it("every committed snapshot is either rendered live or frozen — never a third state", () => {
    const committed = readdirSync(contractsDir)
      .filter((file) => file.endsWith(".schema.json"))
      .sort();
    const rendered = new Set(RENDERED.map(([, , , file]) => file));
    const frozen = new Set(Object.keys(FROZEN_SNAPSHOTS));
    for (const file of committed) {
      expect(rendered.has(file) !== frozen.has(file), `${file} must be rendered XOR frozen`).toBe(
        true,
      );
    }
    expect(committed).toEqual([...rendered, ...frozen].sort());
  });
});

/**
 * The live majors: each row renders its Zod schema and pins the committed
 * snapshot byte-for-byte; the `$id` major must be the one the file name
 * carries (the docs site serves `/schema/<contract>/<major>` by file name).
 */
const RENDERED: ReadonlyArray<
  readonly [name: string, id: string, schema: z.ZodType, file: string]
> = [
  [
    "CandidateProfile",
    CANDIDATE_PROFILE_SCHEMA_ID,
    candidateProfileSchema,
    "candidate-profile.v4.schema.json",
  ],
  ["JobPosting", JOB_POSTING_SCHEMA_ID, jobPostingSchema, "job-posting.v3.schema.json"],
  [
    "CompanyProfile",
    COMPANY_PROFILE_SCHEMA_ID,
    companyProfileSchema,
    "company-profile.v2.schema.json",
  ],
  ["Employment", EMPLOYMENT_SCHEMA_ID, employmentSchema, "employment.v3.schema.json"],
  [
    "AnonymousCandidateProfile",
    ANONYMOUS_CANDIDATE_PROFILE_SCHEMA_ID,
    anonymousCandidateProfileSchema,
    "anonymous-candidate-profile.v4.schema.json",
  ],
  [
    "NotificationEvent",
    NOTIFICATION_EVENT_SCHEMA_ID,
    notificationEventSchema,
    "notification-event.v5.schema.json",
  ],
  [
    "OpenThreadInput",
    OPEN_THREAD_INPUT_SCHEMA_ID,
    openThreadInputSchema,
    "open-thread-input.v2.schema.json",
  ],
  [
    "PostMessageInput",
    POST_MESSAGE_INPUT_SCHEMA_ID,
    postMessageInputSchema,
    "post-message-input.v2.schema.json",
  ],
  ["MatchProposal", MATCH_PROPOSAL_SCHEMA_ID, matchProposalSchema, "match-proposal.v5.schema.json"],
  [
    "MatchDegradation",
    MATCH_DEGRADATION_SCHEMA_ID,
    matchDegradationSchema,
    "match-degradation.v1.schema.json",
  ],
  [
    "JobSearchFacets",
    JOB_SEARCH_FACETS_SCHEMA_ID,
    jobSearchFacetsSchema,
    "job-search-facets.v1.schema.json",
  ],
  ["JobSearchHit", JOB_SEARCH_HIT_SCHEMA_ID, jobSearchHitSchema, "job-search-hit.v3.schema.json"],
  [
    "CandidateSearchFacets",
    CANDIDATE_SEARCH_FACETS_SCHEMA_ID,
    candidateSearchFacetsSchema,
    "candidate-search-facets.v2.schema.json",
  ],
  [
    "TalentPoolEntry",
    TALENT_POOL_ENTRY_SCHEMA_ID,
    talentPoolEntrySchema,
    "talent-pool-entry.v2.schema.json",
  ],
  [
    "TalentPoolMemberEntry",
    TALENT_POOL_MEMBER_ENTRY_SCHEMA_ID,
    talentPoolMemberEntrySchema,
    "talent-pool-member-entry.v3.schema.json",
  ],
  [
    "CandidateEvaluation",
    CANDIDATE_EVALUATION_SCHEMA_ID,
    candidateEvaluationSchema,
    "candidate-evaluation.v1.schema.json",
  ],
];

describe("contract snapshots", () => {
  it.each(RENDERED)(
    "%s JSON Schema matches the committed snapshot byte-for-byte",
    async (_name, id, schema, file) => {
      await expect(render(id, schema)).toMatchFileSnapshot(`../contracts/${file}`);
    },
  );

  it.each(RENDERED)(
    "%s $id carries the major its snapshot file name carries",
    (_name, id, _schema, file) => {
      const match = SNAPSHOT_FILE_PATTERN.exec(file)?.groups;
      expect(match).toBeDefined();
      expect(id).toBe(`https://matchwire.dev/schema/${match?.contract}/${match?.major}`);
    },
  );
});
