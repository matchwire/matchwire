import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "preserves folded certificates, the prior duplicates, the job and the census",
  165,
  `
 INSERT INTO profile_versions(person_id,version,resume)
 SELECT id,1,'{"certificates":[{"name":"SQL"},{"name":"sql"}]}' FROM persons;
 UPDATE persons SET resume='{"certificates":[{"name":"SQL"}]}';
 UPDATE jobs SET posting='{"certificationRequirements":[{"name":"SQL"}]}';
 INSERT INTO cert_terms(normalized,display,person_count) VALUES ('sql','SQL',1);`,
  ["persons", "profile_versions", "jobs", "cert_terms"],
);
