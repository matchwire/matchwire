import assert from "node:assert/strict";
import { test } from "node:test";
import { producerPurposes } from "@matchwire/evals/quality-purposes";
import { UI_PARTY, UI_TRIAL_WORLDS, uiTrialMode } from "./quality-ui-world.ts";

test("every UI purpose in the catalog names a world the UI producer really runs", () => {
  const rows = producerPurposes("ui");
  assert.deepEqual(
    rows.map((row) => [row.id, uiTrialMode(row.id)]),
    [
      ["chat", "explore"],
      ["interview", "mixed"],
    ],
  );
  for (const world of Object.values(UI_TRIAL_WORLDS))
    assert.ok((world.parties as readonly string[]).includes(UI_PARTY));
  // A row whose starting state or parties the producer does not run has no trial.
  const [chat] = rows;
  assert.ok(chat);
  for (const drifted of [
    { ...chat, variant: "proposal" },
    { ...chat, parties: ["S1"] },
    { ...chat, parties: ["C1", "S1"] },
    { ...chat, parties: ["C1", "S1", "C2"] },
  ])
    assert.throws(() => uiTrialMode(chat.id, [drifted] as never), /ui-purpose-world/);
  assert.throws(() => uiTrialMode("proposal"), /ui-purpose-world/);
});
