import { profileUpgrade } from "./testing/initial-schema";

profileUpgrade(
  176,
  "keeps the country without restoring a region from history",
  { desiredLocations: ["JP-13", "JP", "US"] },
  { desiredLocations: ["JP", "US"] },
);
