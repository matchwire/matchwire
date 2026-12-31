import { catalogPurposes } from "@matchwire/evals/quality-purposes";
import { expect, it } from "vitest";
import { actorTrialComplete } from "./testing/quality-actor-run";
import {
  ACTOR_SCENES,
  dailyScene,
  reservedScene,
  scenePerson,
  sceneRow,
  type SceneId,
} from "./testing/quality-actor-scenes";
import { SEED_PLAN, seededToolCalls } from "./testing/quality-party-world";
import { TOOL_STAGES, UNSTAGED_TOOL_LEDGER } from "./testing/quality-scene-coverage";

const ids = Object.keys(ACTOR_SCENES) as SceneId[];

it("K3: holds one scene per MCP row, and each scene's turns name exactly the row's parties", () => {
  expect(ids).toEqual(catalogPurposes("mcp").map((purpose) => purpose.id));
  expect(dailyScene()).toBe("proposal");
  for (const id of ids) {
    const { turns, purpose } = ACTOR_SCENES[id];
    expect(purpose.length).toBeGreaterThan(0);
    expect([...new Set(turns.map((turn) => turn.actor))].sort()).toEqual(
      [...sceneRow(id).parties].sort(),
    );
    turns.forEach((turn, index) => {
      const earlier = turns.slice(0, index).some((t) => t.actor === turn.actor);
      // A resumed turn continues a session that exists; a first turn never resumes.
      expect(turn.resume, `${id} turn ${index}`).toBe(earlier);
    });
  }
  expect(() => sceneRow("chat" as SceneId)).toThrow("purpose-catalog");
  expect(
    ["C1", "C2", "S1", "S2", "reader", "revocable"].map((p) => scenePerson(p as never)),
  ).toEqual(["C1", "C2", "S1", "S2", "C1", "C1"]);
});

it("K2: no scene's prompt names a tool of either realm or a party outside its scene", () => {
  const tools = [
    ...Object.keys(TOOL_STAGES),
    ...UNSTAGED_TOOL_LEDGER.flatMap((entry) => entry.tools),
  ];
  expect(tools.length).toBeGreaterThan(0);
  const own = "00000000-0000-4000-8000-000000000001";
  for (const id of ids) {
    const parties: readonly string[] = sceneRow(id).parties;
    for (const [index, turn] of ACTOR_SCENES[id].turns.entries()) {
      const prompt = turn.prompt(own);
      expect(
        tools.filter((tool) => prompt.includes(tool)),
        `${id} turn ${index}`,
      ).toEqual([]);
      for (const other of ["C1", "C2", "S1", "S2", "reader", "revocable"])
        if (!parties.includes(other))
          expect(prompt, `${id} turn ${index}`).not.toContain(` ${other} `);
    }
  }
});

it("W1: the worker plays the row its reservation names, the daily row with none, and no row for another name", () => {
  for (const id of ids) expect(reservedScene(id)).toBe(sceneRow(id));
  expect(reservedScene("post-interview")).toMatchObject({
    id: "post-interview",
    variant: "post-interview",
    parties: ["C1", "S1", "S2", "C2"],
  });
  expect(reservedScene(undefined)).toBe(sceneRow("proposal"));
  // A UI row, an empty name and a name the catalog never held give no scene at all.
  for (const named of ["chat", "interview", "", "retired"])
    expect(reservedScene(named)).toBeUndefined();
});

it("reads a trial's completion and its seeded call count from the scene and the state", () => {
  const summary = (id: SceneId | undefined, calls: Record<string, number>) => ({
    ...(id ? { purpose: id } : {}),
    status: "completed",
    discoveryOperations: 3,
    replayedOperations: 3,
    replay: { status: "expected_refusal", completedChecks: 1 },
    actorCalls: calls,
    freeFormBodies: 1,
    turns: ACTOR_SCENES[id ?? "proposal"].turns.map((turn) => ({
      actor: turn.actor,
      resumed: turn.resume,
      result: { status: "success" },
    })),
  });
  for (const id of ids) {
    const calls = Object.fromEntries(sceneRow(id).parties.map((party) => [party, 1]));
    expect(actorTrialComplete(summary(id, calls)), id).toBe(true);
    for (const party of sceneRow(id).parties)
      expect(actorTrialComplete(summary(id, { ...calls, [party]: 0 })), `${id} ${party}`).toBe(
        false,
      );
    const cut = summary(id, calls);
    expect(actorTrialComplete({ ...cut, turns: cut.turns.slice(0, -1) })).toBe(false);
  }
  // A summary with no purpose is the daily scene's.
  expect(actorTrialComplete(summary(undefined, { C1: 2, S1: 1 }))).toBe(true);
  expect(actorTrialComplete({ ...summary("proposal", { C1: 1, S1: 1 }), purpose: "chat" })).toBe(
    false,
  );
  // The proposal scene's turns do not complete another scene.
  expect(
    actorTrialComplete({
      ...summary("proposal", { C1: 1, S1: 1, S2: 1, C2: 1 }),
      purpose: "post-interview",
    }),
  ).toBe(false);
  expect(
    Object.fromEntries(Object.keys(SEED_PLAN).map((v) => [v, seededToolCalls(v as never)])),
  ).toEqual({
    new: 0,
    proposal: 3,
    chat: 4,
    "disclosure-open": 5,
    "slot-proposed": 5,
    "post-interview": 8,
    "delivery-open": 5,
    "material-shared": 6,
  });
});
