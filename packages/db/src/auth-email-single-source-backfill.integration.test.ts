import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps identity separate from the current profile and its versions",
  111,
  `INSERT INTO candidate_auth_users(name,email,person_id)
 SELECT name,'one@example.org',id FROM persons;
 UPDATE persons SET email='one@example.org',resume='{"basics":{"name":"Person"}}';
 INSERT INTO profile_versions(person_id,version,resume) SELECT id,1,resume FROM persons;`,
  ["candidate_auth_users", "persons", "profile_versions"],
  async (t) => {
    await expect(
      t.pool.query(
        "INSERT INTO persons(name,email,resume) VALUES ('other','one@example.org','{}')",
      ),
    ).rejects.toMatchObject({ code: "23505" });
  },
);
