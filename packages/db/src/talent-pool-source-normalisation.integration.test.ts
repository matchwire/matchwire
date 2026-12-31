import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps normalized membership and the manual provenance",
  197,
  `INSERT INTO talent_pools(organization_id,kind,name) SELECT id,'manual','pool' FROM organizations;
 INSERT INTO talent_pool_members(organization_id,pool_id,person_id,source)
 SELECT t.organization_id,t.id,p.id,'manual' FROM talent_pools t CROSS JOIN persons p;`,
  ["talent_pool_members", "talent_pools"],
);
