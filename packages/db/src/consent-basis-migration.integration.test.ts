import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps a grant append-only without restoring its basis",
  288,
  `INSERT INTO consent_records(provenance,occurred_at,person_token,grantee_organization_id,kind,level)
 SELECT 'observed',now(),subject_token,o.id,'granted','full' FROM persons p CROSS JOIN organizations o;`,
  ["consent_records"],
  async (t) => {
    await expect(t.pool.query("DELETE FROM consent_records")).rejects.toThrow(/append-only/);
    await expect(t.pool.query("SELECT basis FROM consent_records")).rejects.toMatchObject({
      code: "42703",
    });
  },
);
