import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps the ordered company facts without introducing provenance",
  248,
  `INSERT INTO organization_profiles(organization_id,profile)
 SELECT id,'{"schemaVersion":"2.0.0","facts":[{"text":"first"},{"text":"second"}]}' FROM organizations;`,
  ["organization_profiles"],
);
