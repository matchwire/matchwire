import { z } from "zod";
import en from "../messages/en.json" with { type: "json" };
import ja from "../messages/ja.json" with { type: "json" };
import hans from "../messages/zh-Hans.json" with { type: "json" };
import hant from "../messages/zh-Hant.json" with { type: "json" };
import { docsLocales, localeNames } from "./i18n.ts";

const locale = z.enum(docsLocales);
const text = z.string().regex(/\S/);
const home = z.strictObject({
  title: text,
  description: text,
  story: text,
  market: text,
  action: text,
  guides: text,
  operations: text,
  operationsId: text,
  architecture: text,
  example: text,
  reference: text,
  manual: text,
  connect: text,
  official: text,
  language: text,
});

z.record(locale, text).parse(localeNames);
export const homes = z.record(locale, home).parse({ en, ja, "zh-Hans": hans, "zh-Hant": hant });
