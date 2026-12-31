import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps each term count and its original display spelling",
  274,
  `INSERT INTO skill_terms(normalized,display,person_count) VALUES ('sql','SQL',1);
 INSERT INTO cert_terms(normalized,display,person_count) VALUES ('pmp','PMP',1);
 INSERT INTO company_terms(normalized,display,person_count) VALUES ('company','Company',1);`,
  ["skill_terms", "company_terms", "cert_terms"],
);
