import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { DB_ENQUEUED_TASKS, enqueueEditionJobInTx, enqueueJobInTx, TASK_PRIORITY } from "./queue";
import type { Transaction } from "./transaction";

describe("TASK_PRIORITY maps every db-enqueued task to its band", () => {
  it("pins the record wholesale — 17 tasks, literal values (the job webhook delivery is the EE module's task)", () => {
    expect(TASK_PRIORITY).toEqual({
      "notifications:deliver_email": -20,
      "notifications:deliver_push": -20,
      "notifications:deliver_person_webhook": -20,
      "notifications:deliver_sms": -20,
      "agent:person_cycle": -10,
      "agent:match_note_draft": -10,
      "agent:conversation_reply_draft": -10,
      "agent:job_fit_rejudge": -10,
      "agent:job_fit_person_rejudge": -10,
      "agent:job_fan": -10,
      "rag:reindex_person": 0,
      "rag:reindex_job": 0,
      "profile_import:process_source": 0,
      "profile_import:render_thumbnail": 0,
      "person_avatar:render_display": 0,
      "org_import:process_source": 0,
      "sms:delete_provider_record": 0,
    });
  });
});

/** A transaction that only remembers the statements it was handed, rendered as the database would receive them. */
function recordingTx(): {
  tx: Transaction;
  statements: () => { sql: string; params: unknown[] }[];
} {
  const dialect = new PgDialect();
  const executed: SQL[] = [];
  const execute = vi.fn(async (query: SQL) => {
    executed.push(query);
    return { rows: [] };
  });
  return {
    tx: { execute } as unknown as Transaction,
    statements: () =>
      executed.map((query) => {
        const { sql, params } = dialect.sqlToQuery(query);
        return { sql, params };
      }),
  };
}

describe("enqueueEditionJobInTx", () => {
  const payload = { organizationId: "00000000-0000-4000-8000-000000000001", jobId: null };

  it("refuses every task name the data layer enqueues, naming enqueueJobInTx, before any statement runs", async () => {
    const { tx, statements } = recordingTx();
    // Anti-vacuity: the registry really has names to refuse.
    expect(DB_ENQUEUED_TASKS.length).toBeGreaterThan(10);
    for (const name of DB_ENQUEUED_TASKS) {
      await expect(enqueueEditionJobInTx(tx, name, payload, { priority: 0 })).rejects.toThrow(
        new RegExp(
          `"${name}" is a task the core data layer enqueues: enqueue it through enqueueJobInTx`,
        ),
      );
    }
    expect(statements()).toEqual([]);
  });

  it("writes the module's name, payload, band, retry budget and job key as given, in the caller's transaction", async () => {
    const { tx, statements } = recordingTx();
    await enqueueEditionJobInTx(tx, "notifications:capacity_edge", payload, {
      priority: -10,
      maxAttempts: 3,
      jobKey: "notifications:capacity_edge:org:organization",
    });
    expect(statements()).toEqual([
      {
        sql:
          "SELECT graphile_worker.add_job($1, payload := $2::json, priority := $3::int, " +
          "max_attempts := $4::int, job_key := $5::text)",
        params: [
          "notifications:capacity_edge",
          JSON.stringify(payload),
          -10,
          3,
          "notifications:capacity_edge:org:organization",
        ],
      },
    ]);
  });

  it("writes only what was passed — no budget, no key, no run time — and renders a run time when given", async () => {
    const { tx, statements } = recordingTx();
    await enqueueEditionJobInTx(tx, "billing:purchase_receipt", { a: 1 }, { priority: -20 });
    const runAt = new Date("2026-10-06T00:00:00.000Z");
    await enqueueEditionJobInTx(tx, "billing:purchase_receipt", { a: 1 }, { priority: -20, runAt });
    expect(statements().map((statement) => statement.sql)).toEqual([
      "SELECT graphile_worker.add_job($1, payload := $2::json, priority := $3::int)",
      "SELECT graphile_worker.add_job($1, payload := $2::json, priority := $3::int, run_at := $4::timestamptz)",
    ]);
    expect(statements()[1]?.params).toEqual([
      "billing:purchase_receipt",
      '{"a":1}',
      -20,
      "2026-10-06T00:00:00.000Z",
    ]);
  });

  it("is the core statement's shape: a core enqueue of the same options renders the same argument list", async () => {
    const { tx, statements } = recordingTx();
    const jobId = "00000000-0000-4000-8000-000000000002";
    await enqueueJobInTx(
      tx,
      "agent:job_fan",
      { organizationId: payload.organizationId, jobId },
      { maxAttempts: 3, jobKey: `agent:job_fan:${jobId}` },
    );
    await enqueueEditionJobInTx(
      tx,
      "ee:example_task",
      { organizationId: payload.organizationId, jobId },
      { priority: -10, maxAttempts: 3, jobKey: `ee:example_task:${jobId}` },
    );
    const [core, edition] = statements();
    expect(edition?.sql).toBe(core?.sql);
    expect(edition?.params.slice(1)).toEqual([core?.params[1], -10, 3, `ee:example_task:${jobId}`]);
    expect(core?.params[2]).toBe(-10);
  });
});
