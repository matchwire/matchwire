export const zhHans = {
  interviewDraft: (when: string) => `感谢您协调时间。面试时间已定为${when}。期待与您见面。`,
  declinePatternDraft: (aspect: string, answer: string) =>
    `如果面试中“${aspect}”的评价为“${answer}”，则不再考虑。`,
  languageFluency: {
    native: "母语",
    fluent: "流利",
    business: "商务沟通",
    daily: "日常交流",
    basic: "基础会话",
  },
  skillProficiency: [
    "1 — 在协助下应用",
    "2 — 在指导下完成",
    "3 — 独立完成",
    "4 — 主导并提供建议",
    "5 — 推动并指导",
  ],
  draftingInstructions: {
    match:
      "以读过这份送达职位的人的口吻来写。写出我的经历中与这份职位契合的一点，以及我想确认的一点。最多三句。不推销。不写姓名、联系方式和非公开条件。",
    outreach:
      "以主动迈出一步的人的口吻来写。先写我为什么找到这份职位并对它感兴趣，再写我的经历中契合的一点。最多三句。不写姓名、联系方式和非公开条件。",
  },
} as const;
