import { expect, it } from "vitest";
import { anonymousProfileResponse, stageAnonymousDetail } from "./anonymous-profile-return.server";
import { recordProfileReturns } from "./testing/anonymous-profiles";

it("requires a complete body, a successful final response and no privacy stop", async () => {
  const calls = await recordProfileReturns();
  const controller = new AbortController();
  const send = (next: () => Promise<Response>, init?: RequestInit) => {
    const context = {};
    stageAnonymousDetail(
      context,
      { organizationId: "org", surface: "candidate-detail", personId: "person" },
      { work: [{}], skills: [] },
    );
    const request = new Request("https://example.test", { signal: controller.signal, ...init });
    return anonymousProfileResponse({ context, request }, next);
  };
  const ok = async () => new Response("body");
  for (const status of [202, 302, 500])
    await (await send(async () => new Response("body", { status }))).text();
  await expect(
    send(async () => {
      throw new Error("later failure");
    }),
  ).rejects.toThrow("later failure");
  await (await send(ok, { headers: { "Sec-GPC": "1" } })).text();
  await (await send(ok, { method: "HEAD" })).text();
  await (await send(async () => new Response(""))).text();
  const interrupted = await send(ok);
  controller.abort();
  await interrupted.text();
  expect(calls).toEqual([]);
});
