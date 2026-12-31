import { createHash } from "node:crypto";
import {
  type AccountCommit,
  accountAfterCommitSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import { loadInlineEdition } from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { restoreCommunityEdition } from "./paused-organizations";

export async function observeAuth(mode?: "fail" | "decline") {
  const calls: AccountCommit[] = [];
  const prepared: object[] = [];
  const preparedAt: number[] = [];
  const starts: { operation: object; entry: string; realm: string; startedAt: string }[] = [];
  const applications: { operation: object; requestId: string; appliedAt: string }[] = [];
  onTestFinished(restoreCommunityEdition);
  const finish = (): Promise<void> => {
    if (mode === "fail") throw new Error("unavailable");
    return new Promise(() => {});
  };
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(accountAfterCommitSlot, [
      {
        id: "auth",
        challenge: async ({ allow }) => {
          if (mode !== "decline") allow();
        },
        prepare: ({ operation, signupStart }) => {
          prepared.push(operation);
          preparedAt.push(Date.now());
          if (signupStart) starts.push({ operation, ...signupStart });
          return finish();
        },
        applied: (input) => {
          applications.push(input);
          return finish();
        },
        run: (fact) => {
          calls.push(fact);
          return finish();
        },
      },
    ]);
  });
  return { calls, starts, applications, prepared, preparedAt };
}

/** The digest a notice carries for the session cookie an answer set, as the browser will send it. */
export function sessionOf(answer: Headers, realm: "candidate" | "staff") {
  const name = `${realm === "candidate" ? "mw-cand" : "mw-staff"}.session_token=`;
  const pairs = answer
    .getSetCookie()
    .map((line) => line.split(";")[0] ?? "")
    .filter((pair) => pair.startsWith(name));
  const pair = pairs[pairs.length - 1];
  if (!pair || pair === name) throw new Error("the answer set no session");
  return createHash("sha256").update(pair).digest("hex");
}

/** The session a notice names, read across the arms that may carry one. */
export function sessionIn(fact: AccountCommit | undefined) {
  return fact && "session" in fact ? fact.session : undefined;
}
