import { profileUpgrade } from "./testing/initial-schema";

profileUpgrade(
  46,
  "preserves derived availability and the prior contradictory version",
  { mobility: "not_looking", openToWork: true },
  { mobility: "not_looking", openToWork: false },
);
