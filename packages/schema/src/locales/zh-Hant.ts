export const zhHant = {
  interviewDraft: (when: string) => `謝謝您協調時間。面試時間已訂於${when}。期待與您見面。`,
  declinePatternDraft: (aspect: string, answer: string) =>
    `若面試中「${aspect}」的評價為「${answer}」，則婉拒。`,
  languageFluency: {
    native: "母語",
    fluent: "流利",
    business: "商務溝通",
    daily: "日常會話",
    basic: "基礎會話",
  },
  skillProficiency: [
    "1 — 在協助下應用",
    "2 — 在指導下完成",
    "3 — 獨立完成",
    "4 — 主導並提供建議",
    "5 — 推動並指導",
  ],
  draftingInstructions: {
    match:
      "以讀過這份送達職缺的人的口吻來寫。寫出我的經歷中與這份職缺契合的一點，以及我想確認的一點。最多三句。不推銷。不寫姓名、聯絡方式和非公開條件。",
    outreach:
      "以主動踏出一步的人的口吻來寫。先寫我為什麼找到這份職缺並對它感興趣，再寫我的經歷中契合的一點。最多三句。不寫姓名、聯絡方式和非公開條件。",
  },
} as const;
