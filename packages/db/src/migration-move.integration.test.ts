import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "preserves identities, the first profile version, job ownership and orphan embeddings",
  2,
  `UPDATE persons SET email='ada@example.org',resume='{"basics":{"name":"Ada"}}';
 INSERT INTO profile_versions(person_id,version,resume) SELECT id,1,resume FROM persons;
 INSERT INTO chunks(owner_type,owner_id,source,section,text,embedding,embedding_model,embedding_dims)
 SELECT 'person',gen_random_uuid(),'resume','summary','orphan',array_fill(0.1::real,ARRAY[1536])::vector,'text-embedding-3-large',1536;`,
  ["persons", "organizations", "jobs", "profile_versions", "chunks"],
  async (t) => {
    expect(
      (await t.pool.query("SELECT subject_token <> id AS distinct_token FROM persons")).rows,
    ).toEqual([{ distinct_token: true }]);
    expect(
      (
        await t.pool.query(
          "SELECT to_regclass('companies') AS companies,to_regclass('candidates') AS candidates",
        )
      ).rows,
    ).toEqual([{ companies: null, candidates: null }]);
  },
);
