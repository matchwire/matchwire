import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { hash } from "@matchwire/evals/quality-artifacts";
import { boundedBytes, loadJson } from "@matchwire/evals/quality-storage";
import { saveActorDocument } from "../../backend/src/testing/quality-actor-run.ts";
import type { UiRecord } from "./quality-ui-record.ts";
import type { openUiSession } from "./quality-ui-session.ts";

export const uiImagesSchema = z.strictObject({
  version: z.literal(1),
  images: z
    .array(
      z.strictObject({
        sequence: z.number().int().min(1).max(100),
        actor: z.literal("self"),
        operationDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        path: z.enum(["/decisions", "/conversations/{thread}"]),
        inspection: z.literal("owned-product-text-no-secrets-masked-media"),
        pngBase64: z.string().max(700000),
      }),
    )
    .max(2),
  missing: z.boolean(),
});
/** An absent capture is explicit evidence of missing images, never a successful capture. */
export function finalizeUiEvidence(store: string) {
  if (!existsSync(join(store, "ui-images.json")))
    saveActorDocument(
      store,
      "ui-images.json",
      uiImagesSchema.parse({ version: 1, images: [], missing: true }),
    );
}
/** Trusted evidence only: the actor receives neither capture tools nor file paths. */
export async function captureUiEvidence(
  session: Awaited<ReturnType<typeof openUiSession>>,
  record: UiRecord,
  store: string,
) {
  const path = join(store, "ui-images.json");
  const document = existsSync(path)
    ? uiImagesSchema.parse(loadJson(path))
    : { version: 1 as const, images: [], missing: false };
  try {
    const operation = record.operations.at(-1);
    if (operation?.state !== "observed" || document.images.length >= 2)
      throw new Error("unavailable");
    const evidence = await session.boundary.evidence();
    document.images.push(
      uiImagesSchema.shape.images.element.parse({
        sequence: operation.sequence,
        actor: "self",
        operationDigest: hash(boundedBytes(operation)),
        imageDigest: hash(evidence.bytes),
        path: evidence.path,
        inspection: "owned-product-text-no-secrets-masked-media",
        pngBase64: evidence.bytes.toString("base64"),
      }),
    );
  } catch {
    document.missing = true;
  }
  saveActorDocument(store, "ui-images.json", uiImagesSchema.parse(document));
  return document;
}
