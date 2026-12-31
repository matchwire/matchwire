import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startProbeChild, startProbePeer } from "./src/testing/event-capture";

/**
 * What the built `local-names` preamble does in a child that loads it with
 * `--import`: a host name under `.test` reaches a server on 127.0.0.1 through
 * node:http and through fetch, and a lookup that asks for every address gets
 * the same one. No resolver is asked: `.test` is reserved and answers nowhere,
 * so a child in which the preamble did nothing fails these calls.
 *
 * Outside `src/` for the reason `scrub-hooks-dist.test.ts` gives.
 */
const PREAMBLE = fileURLToPath(new URL("./dist/testing/local-names.js", import.meta.url));
const NAME = "o1234567.ingest.sentry.test";

const PROBE = `
import { lookup } from "node:dns";
import { get } from "node:http";
const at = "http://${NAME}:" + new URL(process.env.PROBE_PEER).port;
await new Promise((done, failed) =>
  get(at + "/http", (res) => res.resume().once("end", done)).once("error", failed),
);
await (await fetch(at + "/fetch")).text();
const all = await new Promise((done, failed) =>
  lookup("${NAME}", { all: true }, (error, found) => (error ? failed(error) : done(found))),
);
await (await fetch(process.env.PROBE_PEER + "/all/" + encodeURIComponent(JSON.stringify(all)))).text();
console.log("PORT=0");
process.stdin.resume().once("end", () => process.exit(0));
`;

describe("the built local-names preamble", () => {
  it("resolves a name under .test to 127.0.0.1 for node:http, fetch and a lookup of every address", async () => {
    expect(
      existsSync(PREAMBLE),
      "dist/ is missing — run `pnpm --filter @matchwire/observability build`",
    ).toBe(true);
    const peer = await startProbePeer();
    try {
      const child = await startProbeChild({
        cwd: fileURLToPath(new URL(".", import.meta.url)),
        nodeArgs: ["--import", PREAMBLE],
        script: PROBE,
        env: { PROBE_PEER: peer.origin },
      });
      await child.finish();

      expect(peer.received().map(({ path }) => decodeURIComponent(path))).toEqual([
        "/http",
        "/fetch",
        `/all/${JSON.stringify([{ address: "127.0.0.1", family: 4 }])}`,
      ]);
      // Each call named the host it was given: the name, not the address.
      const hosts = peer.received().map(({ headers }) => headers.host?.split(":")[0]);
      expect(hosts.slice(0, 2)).toEqual([NAME, NAME]);
    } finally {
      await peer.close();
    }
  });
});
