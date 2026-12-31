import { expect } from "vitest";
import { verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps a published legacy job visible and a draft unpublished",
  9,
  `INSERT INTO jobs(organization_id,title,posting,published_at)
 SELECT id,'published','{}',now() FROM organizations;`,
  ["jobs"],
  async (t) => {
    expect(
      (await t.pool.query("SELECT published_at IS NULL AS draft FROM jobs ORDER BY title")).rows,
    ).toEqual([{ draft: true }, { draft: false }]);
  },
);
