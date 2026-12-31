import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "preserves surviving filters, null filters and disabled subscriptions",
  250,
  `INSERT INTO person_webhook_endpoints(person_id,url,secret,kinds,active)
 SELECT id,'https://example.org/'||n,'fixture',kinds,active FROM persons CROSS JOIN
 (VALUES (1,ARRAY['message_received','candidacy_stage_changed'],true),(2,NULL,true),(3,NULL,false)) AS v(n,kinds,active);`,
  ["person_webhook_endpoints"],
);
