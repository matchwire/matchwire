export const en = {
  interviewDraft: (when: string) =>
    `Thank you for arranging a time with us. Your interview is confirmed for ${when}. We look forward to meeting you.`,
  declinePatternDraft: (aspect: string, answer: string) =>
    `Decline if the interview rating for “${aspect}” is “${answer}”.`,
  languageFluency: {
    native: "Native",
    fluent: "Fluent",
    business: "Business",
    daily: "Daily conversation",
    basic: "Basic conversation",
  },
  skillProficiency: [
    "1 — Apply with support",
    "2 — Deliver under direction",
    "3 — Deliver independently",
    "4 — Lead and advise",
    "5 — Drive and coach",
  ],
  draftingInstructions: {
    match:
      "Write as someone who has read the job that arrived. Name one place where my background fits this job and one thing I want to check. Three sentences at most. Do not sell. Never write my name, contact details or private conditions.",
    outreach:
      "Write as someone taking the first step. Say first why I found this job and why it caught my interest, then one place where my background fits. Three sentences at most. Never write my name, contact details or private conditions.",
  },
} as const;
