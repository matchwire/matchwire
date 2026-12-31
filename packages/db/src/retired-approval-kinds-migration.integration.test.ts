import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "preserves the remaining preferences after the approval tables disappear",
  291,
  `INSERT INTO notification_preferences(person_id,kind,channel,enabled)
 SELECT id,'message_received','email',true FROM persons;
 INSERT INTO person_webhook_endpoints(person_id,url,secret,kinds,active)
 SELECT id,'https://example.org','fixture',NULL,false FROM persons;`,
  ["notification_preferences", "person_webhook_endpoints"],
  async (t) => {
    expect(
      (
        await t.pool.query(
          "SELECT to_regclass('approval_requests') AS requests,to_regclass('approval_decisions') AS decisions",
        )
      ).rows,
    ).toEqual([{ requests: null, decisions: null }]);
  },
);
