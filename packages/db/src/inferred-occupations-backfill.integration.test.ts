import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps numbered occupation references while preserving job and profile history",
  223,
  `INSERT INTO occupations(name_en,name_ja,name_zh_hans,name_zh_hant) VALUES('Engineer','技術者','工程师','工程師');
 INSERT INTO job_versions(organization_id,job_id,version,posting)
 SELECT organization_id,id,1,'{"occupations":[{"provenance":"inferred"}]}' FROM jobs;
 INSERT INTO profile_versions(person_id,version,resume) SELECT id,1,'{"desiredOccupations":[]}' FROM persons;
 UPDATE jobs SET posting=jsonb_build_object('occupations',jsonb_build_array(jsonb_build_object('id',o.id))) FROM occupations o;
 UPDATE persons SET resume=jsonb_build_object('desiredOccupations',jsonb_build_array(jsonb_build_object('id',o.id))) FROM occupations o;`,
  ["jobs", "job_versions", "occupations", "persons", "profile_versions"],
);
