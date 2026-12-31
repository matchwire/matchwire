import { afterEach, describe, expect, it, vi } from "vitest";
import { BRIEF_REVISION_SCAN_TASK } from "./brief-revision-scan";
import { CANDIDATE_AGENT_ASSESS_TASK } from "./candidate-agent-assess";
import { CANDIDATE_AGENT_SCAN_TASK, runCandidateAgentScanTask } from "./candidate-agent-scan";
import { JOB_FIT_SCAN_TASK, runJobFitScanTask } from "./job-fit-scan";
import { taskList } from "./tasks";

vi.mock("./candidate-agent-scan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./candidate-agent-scan")>()),
  runCandidateAgentScanTask: vi.fn(),
}));

vi.mock("./job-fit-scan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./job-fit-scan")>()),
  runJobFitScanTask: vi.fn(),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

// `getDb()` builds a lazy pool from this URL without connecting; the mocked
// run cores never touch it, so a real database is neither needed nor reached.
const stubDbUrl = () => vi.stubEnv("DATABASE_URL", "postgres://example.invalid/mw");

const makeHelpers = () => {
  const addJob = vi.fn().mockResolvedValue(undefined);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { addJob, helpers: { addJob, logger } as never };
};

const getTask = (name: string) => {
  const task = taskList[name];
  if (typeof task !== "function") throw new Error(`${name} not registered`);
  return task;
};

describe("agent:candidate_scan → agent:candidate_assess", () => {
  it("enqueues the assessment with its task-name jobKey after a successful scan", async () => {
    stubDbUrl();
    vi.mocked(runCandidateAgentScanTask).mockResolvedValue({
      scanned: 0,
      running: 0,
      inserted: 0,
    });
    const { addJob, helpers } = makeHelpers();
    await getTask(CANDIDATE_AGENT_SCAN_TASK)({}, helpers);
    expect(addJob).toHaveBeenCalledExactlyOnceWith(
      CANDIDATE_AGENT_ASSESS_TASK,
      {},
      // Keep the priority literal so a changed default cannot move the whole chain unnoticed.
      { jobKey: CANDIDATE_AGENT_ASSESS_TASK, priority: 10 },
    );
  });

  it("enqueues nothing when the scan throws — the safety-net cron row owns that night", async () => {
    stubDbUrl();
    vi.mocked(runCandidateAgentScanTask).mockRejectedValue(new Error("scan failed"));
    const { addJob, helpers } = makeHelpers();
    await expect(getTask(CANDIDATE_AGENT_SCAN_TASK)({}, helpers)).rejects.toThrow("scan failed");
    expect(addJob).not.toHaveBeenCalled();
  });
});

describe("agent:job_fit_scan → agent:brief_revision_scan", () => {
  it("enqueues the brief-revision walk with its task-name jobKey after a successful fit walk", async () => {
    stubDbUrl();
    vi.mocked(runJobFitScanTask).mockResolvedValue({
      organizations: 0,
      pairs: 0,
      derivationAttempts: 0,
      derived: 0,
      judgeAttempts: 0,
      judged: 0,
      skipped: 0,
      noBrief: 0,
      unavailable: 0,
      failed: 0,
      dropped: 0,
    });
    const { addJob, helpers } = makeHelpers();
    await getTask(JOB_FIT_SCAN_TASK)({}, helpers);
    expect(addJob).toHaveBeenCalledExactlyOnceWith(
      BRIEF_REVISION_SCAN_TASK,
      {},
      { jobKey: BRIEF_REVISION_SCAN_TASK, priority: 10 },
    );
  });

  it("enqueues nothing when the fit walk throws — the safety-net cron row owns that night", async () => {
    stubDbUrl();
    vi.mocked(runJobFitScanTask).mockRejectedValue(new Error("fit walk failed"));
    const { addJob, helpers } = makeHelpers();
    await expect(getTask(JOB_FIT_SCAN_TASK)({}, helpers)).rejects.toThrow("fit walk failed");
    expect(addJob).not.toHaveBeenCalled();
  });
});
