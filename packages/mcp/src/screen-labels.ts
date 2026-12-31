import { SUPPORTED_LOCALES, writtenBy, type SupportedLocale } from "@matchwire/schema";
import { z } from "zod";

type Label = Readonly<Record<SupportedLocale, string>>;
export type ScreenLabels = Readonly<Record<string, Label>>;

// Only display data crosses the boundary. The discovery schema remains English.
export const screenLabelsSchema = writtenBy(
  "matchwire",
  z.record(z.string().max(100), z.record(z.enum(SUPPORTED_LOCALES), z.string().max(100))),
)
  .optional()
  .describe(
    "Screen labels by English name. Use the reader's language in replies, or English if unknown.",
  );

function dictionary(...labels: Label[]): ScreenLabels {
  return Object.freeze(Object.fromEntries(labels.map((label) => [label.en, Object.freeze(label)])));
}

const save = { en: "Save", ja: "気になる", "zh-Hans": "收藏", "zh-Hant": "收藏" };
const unsave = {
  en: "Unsave",
  ja: "気になるを取り消す",
  "zh-Hans": "取消收藏",
  "zh-Hant": "取消收藏",
};
const decisions = { en: "Decisions", ja: "決めること", "zh-Hans": "决定", "zh-Hant": "決定" };
const interested = { en: "Interested", ja: "興味あり", "zh-Hans": "感兴趣", "zh-Hant": "有興趣" };
const pass = { en: "Pass", ja: "見送る", "zh-Hans": "跳过", "zh-Hant": "跳過" };
const salary = {
  en: "Desired salary",
  ja: "希望年収",
  "zh-Hans": "期望薪资",
  "zh-Hant": "期望年薪",
};
const chat = { en: "Chat", ja: "チャット", "zh-Hans": "聊天", "zh-Hant": "聊天" };
const selection = { en: "Selection", ja: "選考", "zh-Hans": "选拔", "zh-Hant": "甄選" };
const evaluation = { en: "Evaluation", ja: "評価", "zh-Hans": "评价", "zh-Hant": "評估" };
const requests = {
  en: "Evaluation requests",
  ja: "評価依頼",
  "zh-Hans": "评价请求",
  "zh-Hant": "評估邀請",
};
const nextRound = {
  en: "Pass (next round)",
  ja: "通過（次へ）",
  "zh-Hans": "通过（下一轮）",
  "zh-Hant": "通過（下一輪）",
};
const proposal = { en: "Proposal", ja: "提案", "zh-Hans": "提议", "zh-Hant": "提議" };
const mutual = {
  en: "Mutual interest",
  ja: "両想い",
  "zh-Hans": "双方均表示感兴趣",
  "zh-Hant": "雙方都有興趣",
};
const candidate = { en: "Candidate", ja: "候補者", "zh-Hans": "候选人", "zh-Hant": "候選人" };

export const candidateLabels = dictionary(
  save,
  unsave,
  decisions,
  interested,
  pass,
  salary,
  chat,
  proposal,
  mutual,
  candidate,
);

export const staffLabels = dictionary(
  decisions,
  salary,
  chat,
  selection,
  evaluation,
  requests,
  nextRound,
  proposal,
  mutual,
  candidate,
);

export const evaluatorLabels = dictionary(evaluation, requests, candidate);
