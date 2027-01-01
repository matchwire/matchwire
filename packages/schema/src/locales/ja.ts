export const ja = {
  interviewDraft: (when: string) =>
    `日程のご調整ありがとうございます。面接は${when}に確定しました。当日はよろしくお願いいたします。`,
  declinePatternDraft: (aspect: string, answer: string) =>
    `「${aspect}」への面談の評価が「${answer}」の場合は見送り`,
  languageFluency: {
    native: "母語",
    fluent: "流暢",
    business: "ビジネス会話",
    daily: "日常会話",
    basic: "基礎会話",
  },
  skillProficiency: [
    "1 — 補助的に適用",
    "2 — 指示のもとで遂行",
    "3 — 自律的に遂行",
    "4 — 主導・助言",
    "5 — 推進・指導",
  ],
  draftingInstructions: {
    match:
      "届いた求人を読んだ側の言葉で書く。私の経歴のどこがこの求人に合うかを一つ、確かめたい点を一つ。三文以内。売り込まない。氏名・連絡先・非公開の条件は書かない。",
    outreach:
      "自分から一歩踏み出す側の言葉で書く。なぜこの求人を見つけて気になったかを先に、経歴の合う点を一つ。三文以内。氏名・連絡先・非公開の条件は書かない。",
  },
} as const;
