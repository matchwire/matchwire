import { profileUpgrade } from "./testing/initial-schema";

profileUpgrade(
  172,
  "preserves normalized locations and their historical spellings",
  { desiredLocations: ["jp", "JP", "US"] },
  { desiredLocations: ["JP", "US"] },
);
