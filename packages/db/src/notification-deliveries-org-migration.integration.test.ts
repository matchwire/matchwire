import { expect } from "vitest";
import { expectViolation, verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "requires the recorded organization and protects deliveries across partitions",
  128,
  `INSERT INTO notification_deliveries(provenance,occurred_at,recipient_token,kind,channel,subject_kind,subject_ref,organization_id)
 SELECT 'observed',now(),p.subject_token,'message_received','email','job',j.id::text,j.organization_id FROM jobs j CROSS JOIN persons p;`,
  ["notification_deliveries"],
  async (t) => {
    await expect(t.pool.query("DELETE FROM notification_deliveries")).rejects.toThrow(
      /append-only/,
    );
    await expectViolation(
      t.pool.query(
        "INSERT INTO notification_deliveries(provenance,occurred_at,recipient_token,kind,channel,subject_kind,subject_ref) VALUES ('observed',now(),gen_random_uuid(),'message_received','email','job','opaque')",
      ),
      { column: "organization_id" },
    );
  },
);
