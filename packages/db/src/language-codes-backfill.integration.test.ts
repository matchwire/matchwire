import { profileUpgrade } from "./testing/initial-schema";

profileUpgrade(
  129,
  "preserves the coded fluency and the source language in history",
  { languages: [{ language: "English", cefr: "C2" }] },
  { languages: [{ code: "en", fluency: "fluent" }] },
);
