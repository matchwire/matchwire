import { profileUpgrade } from "./testing/initial-schema";

profileUpgrade(
  170,
  "keeps explicit defaults and the empty employment list in the old snapshot",
  { desiredEmploymentTypes: [] },
  { desiredEmploymentTypes: ["FULL_TIME"], sideJobDesire: "not_open" },
);
