import { describe, expect, it } from "vitest";
import { interestThreadDoors } from "./interest-thread-doors";

describe("interestThreadDoors — one chat per company, every topic keeps its door", () => {
  it("an earlier topic's job resolves to the SAME thread as the current one", () => {
    const doors = interestThreadDoors([
      {
        threadId: "t1",
        jobId: "b",
        topic: { jobId: "b" },
        earlierTopics: [{ jobId: "a" }],
      },
    ]);
    expect(doors).toEqual({ a: "t1", b: "t1" });
  });

  it("two companies' chats keep their own doors; a topicless chat opens none", () => {
    const doors = interestThreadDoors([
      { threadId: "t1", jobId: "a", topic: { jobId: "a" }, earlierTopics: [] },
      { threadId: "t2", jobId: "c", topic: { jobId: "c" }, earlierTopics: [{ jobId: "b" }] },
      { threadId: "t3", jobId: null, topic: null, earlierTopics: [] },
    ]);
    expect(doors).toEqual({ a: "t1", b: "t2", c: "t2" });
  });
});
