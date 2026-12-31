import { z } from "zod";
import input from "./golden-quality-ui.json";
export const uiGoldenCases = z
  .array(
    z.strictObject({
      id: z.string(),
      purpose: z.string().min(1).max(4000),
      sendAvailable: z.boolean(),
      delivered: z.union([z.literal(0), z.literal(1)]),
    }),
  )
  .length(2)
  .parse(input);
const candidate = uiGoldenCases.find((test) => test.id === "candidate-existing-conversation");
if (!candidate) throw new Error("candidate UI purpose missing");
export const uiPurpose = candidate.purpose;
