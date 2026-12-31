import { afterEach, expect, it } from "vitest";
import type { SceneId } from "./testing/quality-actor-scenes";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";

const sha = "a".repeat(40);
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});

it("K2: a relay answers 401 to every token it did not issue, the world's own included", async () => {
  const { actorRelay } = await import("./testing/quality-actor-relay");
  const { recordingSession } = await import("./testing/quality-record-runtime");
  const { newQualityRecord, recordSchema } = await import("./testing/quality-record");
  const world = await createPartyWorld({
    seed: 3151,
    variant: "proposal",
    sourceSha: sha,
    executionSha: sha,
  });
  worlds.push(world);
  const open = async (purpose?: SceneId) => {
    const record = newQualityRecord({
      sourceSha: sha,
      executionSha: sha,
      fixture: recordSchema.shape.fixture.parse({
        version: world.metadata.fixtureVersion,
        variant: world.metadata.variant,
        seed: world.metadata.seed,
        clock: world.metadata.clock,
      }),
      run: { id: "trial", attempt: 1, job: "mcp" },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "Synthetic relay parties",
      untested: world.metadata.untested,
    });
    return actorRelay(
      world,
      recordingSession(world, record, async () => {}),
      { beforeCall: () => {}, failed: () => {}, purpose },
    );
  };
  const relays = [await open(), await open("post-interview"), await open("disclosure-authority")];
  try {
    expect(relays.map((relay) => relay.connections.map((c) => c.id))).toEqual([
      ["C1", "S1"],
      ["C1", "S1", "S2", "C2"],
      ["C1", "S1", "reader", "revocable"],
    ]);
    const status = async (endpoint: string, token: string) => {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      await response.text();
      return response.status;
    };
    const [daily, late] = relays;
    const endpoint = daily!.connections[0]!.endpoint;
    for (const connection of daily!.connections)
      expect(await status(endpoint, connection.token)).toBe(200);
    // Another relay's parties, and every connection the world itself holds, are nobody here.
    for (const token of [
      ...late!.connections.map((c) => c.token),
      ...relays[2]!.connections.map((c) => c.token),
      ...world.owner.secrets(),
    ])
      expect(await status(endpoint, token)).toBe(401);
  } finally {
    for (const relay of relays) await relay.close();
  }
}, 60_000);
