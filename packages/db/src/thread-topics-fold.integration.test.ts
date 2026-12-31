import { expectViolation, verifyUpgrade } from "./testing/initial-schema";

verifyUpgrade(
  "keeps messages and the topic history on the surviving thread",
  213,
  `INSERT INTO threads(organization_id) SELECT id FROM organizations;
 INSERT INTO thread_topics(organization_id,thread_id,kind,ref,opened_at)
 SELECT t.organization_id,t.id,'job',j.id,now() FROM threads t CROSS JOIN jobs j;
 INSERT INTO messages(organization_id,thread_id,sender_person_id,body,created_at)
 SELECT t.organization_id,t.id,p.id,n::text,now()+n*interval '1 second' FROM threads t CROSS JOIN persons p CROSS JOIN generate_series(1,2) n;`,
  ["threads", "thread_topics", "messages"],
  async (t) => {
    await expectViolation(t.pool.query("UPDATE thread_topics SET kind='other'"), {
      constraint: "thread_topics_kind_check",
    });
  },
);
