import { describe, expect, it } from "vitest";
import { z } from "zod";
import { listProposalOptionsTool, proposeJobsTool } from "./proposal-tools";

const actorPersonId = crypto.randomUUID();
const threadId = crypto.randomUUID();
const personToken = crypto.randomUUID();

for (const tool of [listProposalOptionsTool, proposeJobsTool]) {
  describe(tool.name, () => {
    const validate = (target: Record<string, unknown>) => {
      const input = z
        .object(tool.inputSchema)
        .parse({ actorPersonId, ...target, ...(tool.kind === "write" && { terms: true }) });
      return tool.refineInput?.(input);
    };
    it("accepts exactly one valid candidate reference without changing it", () => {
      for (const target of [{ threadId }, { personToken }]) {
        expect(validate(target)).toMatchObject(target);
      }
      for (const target of [
        {},
        { threadId, personToken },
        { threadId: "invalid" },
        { personToken: "invalid" },
      ]) {
        expect(() => validate(target)).toThrow(z.ZodError);
      }
    });
  });
}

it("still requires distinct jobs within the limit, or terms", () => {
  const jobId = crypto.randomUUID();
  for (const jobIds of [
    [],
    [jobId, jobId],
    Array.from({ length: 51 }, () => crypto.randomUUID()),
  ]) {
    expect(() =>
      proposeJobsTool.refineInput?.(
        z.object(proposeJobsTool.inputSchema).parse({ actorPersonId, threadId, jobIds }),
      ),
    ).toThrow(z.ZodError);
  }
});
