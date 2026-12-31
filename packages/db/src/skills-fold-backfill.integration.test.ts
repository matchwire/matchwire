import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "preserves folded skills, the prior duplicates, the job and the census",
  160,
  `
 INSERT INTO profile_versions(person_id,version,resume)
 SELECT id,1,'{"skills":[{"name":"SQL"},{"name":"sql"}]}' FROM persons;
 UPDATE persons SET resume='{"skills":[{"name":"SQL"}]}';
 UPDATE jobs SET posting='{"skillRequirements":[{"name":"SQL"}]}';
 INSERT INTO skill_terms(normalized,display,person_count) VALUES ('sql','SQL',1);`,
  ["persons", "profile_versions", "jobs", "skill_terms"],
);
