import { SUPPORTED_LOCALES } from "@matchwire/schema";
import { expect, it } from "vitest";
import { renderPushPayload } from "./deliver-push";

it.each(SUPPORTED_LOCALES)(
  "%s keeps the recipient's landing even without an app origin",
  (locale) => {
    for (const [kind, realm, landingPath, path] of [
      ["proposal_received", "candidate", "/decisions?tab=match", "/decisions?tab=match"],
      ["proposal_received", "candidate", undefined, "/decisions"],
      ["material_request_received", "candidate", undefined, "/decisions?tab=material"],
      [
        "interview_schedule_updated",
        "staff",
        "/org/decisions/schedule/id",
        "/org/decisions/schedule/id",
      ],
      ["interview_schedule_updated", "staff", undefined, "/org/decisions"],
      ["evaluation_requested", "staff", undefined, "/evaluation-requests"],
    ] as const) {
      const options = { locale, realm, ...(landingPath && { landingPath }) };
      const base = renderPushPayload(kind, "ref", options);
      expect(base.url).toBe(path);
      expect(base.tag).toBe(`${kind}:ref`);
      for (const [webUrl, origin] of [
        ["https://operator.example", "https://operator.example"],
        ["https://operator.example/", "https://operator.example"],
        [" http://localhost:3010/app?q=1#top ", "http://localhost:3010"],
        ["", ""],
        ["   ", ""],
        ["invalid", ""],
        ["ftp://operator.example", ""],
        ["https://user@operator.example", ""],
      ] as const) {
        expect(renderPushPayload(kind, "ref", { ...options, webUrl })).toEqual({
          ...base,
          url: origin + path,
        });
      }
    }
  },
);
