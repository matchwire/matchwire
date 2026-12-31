import { profileUpgrade } from "./testing/initial-schema";

profileUpgrade(
  205,
  "keeps active intent without rewriting the earlier version",
  { mobility: "ready_to_move", openToWork: true },
  { mobility: "actively_looking", openToWork: true },
);
