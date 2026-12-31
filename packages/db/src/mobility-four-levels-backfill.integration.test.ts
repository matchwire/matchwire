import { profileUpgrade } from "./testing/initial-schema";

profileUpgrade(
  110,
  "keeps the old intent in the version and the settled intent on the profile",
  { mobility: "open_to_info" },
  { mobility: "not_looking", openToWork: false },
);
