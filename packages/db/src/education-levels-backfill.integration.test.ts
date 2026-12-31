import { profileUpgrade } from "./testing/initial-schema";

profileUpgrade(
  131,
  "preserves the study type and the level that was mapped from it",
  { education: [{ studyType: "Bachelor" }] },
  { education: [{ studyType: "Bachelor", level: "bachelor" }] },
);
