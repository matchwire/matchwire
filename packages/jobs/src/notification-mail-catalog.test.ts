import { parse, TYPE } from "@formatjs/icu-messageformat-parser";
import {
  NOTIFICATION_WORK_CLASS,
  STAFF_NOTIFICATION_RECIPIENT_KINDS,
  type StaffNotificationRecipientKind,
  type SupportedLocale,
  SUPPORTED_LOCALES,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  CANDIDATE_NOTIFICATION_MAIL_KINDS,
  type CandidateNotificationMailKind,
} from "./notification-landing";
import { renderPushPayload } from "./deliver-push";
import { notifications } from "./notification-locales";
import {
  candidacyStageChangedMail,
  EXTERNAL_STAGE_ARMS,
  formatInterviewStartTime,
  interviewCancelledMail,
  interviewReminderMail,
  interviewScheduleConfirmedMail,
  interviewSlotEventReservation,
  interviewSlotIcsContent,
  interviewSlotNudgeMail,
  messageDigestMail,
  notificationMailFor,
  proposalMail,
  pushCompanyLine,
  resolveNotificationLocale,
  staffInterviewCancelledMail,
  staffInterviewStartMail,
  staffMessageDigestMail,
  staffNotificationMailFor,
} from "./notification-mail-catalog";

const CASES = SUPPORTED_LOCALES.flatMap((locale) =>
  CANDIDATE_NOTIFICATION_MAIL_KINDS.map((kind) => [locale, kind] as const),
);

const STAFF_CASES = SUPPORTED_LOCALES.flatMap((locale) =>
  STAFF_NOTIFICATION_RECIPIENT_KINDS.map((kind) => [locale, kind] as const),
);

function render(locale: SupportedLocale, kind: CandidateNotificationMailKind) {
  if (kind === "message_received") return messageDigestMail(2, { locale });
  if (kind === "candidacy_stage_changed") return candidacyStageChangedMail("offered", { locale });
  return notificationMailFor(kind, { locale });
}

function renderStaff(locale: SupportedLocale, kind: StaffNotificationRecipientKind) {
  if (kind === "message_received") return staffMessageDigestMail(2, { locale });
  return staffNotificationMailFor(kind, { locale });
}

function expectPreferenceLineWithoutLink(lines: string[]) {
  const preference = lines.at(-4) ?? "";
  expect(preference.trim().length).toBeGreaterThan(0);
  expect(preference).not.toContain("http");
}

describe("notification mail catalog", () => {
  it.each(CASES)("%s/%s renders a non-empty subject and body", (locale, kind) => {
    const mail = render(locale, kind);
    expect(mail.subject.trim().length).toBeGreaterThan(0);
    expect(mail.text.trim().length).toBeGreaterThan(0);
    expect(mail.text).not.toContain("http");
  });

  it.each(CASES)("%s/%s carries a text-derived HTML part", (locale, kind) => {
    const linkless = render(locale, kind);
    expect(linkless.html).toContain("<!doctype html>");
    expect(linkless.html).not.toContain("<a ");
    expect(linkless.html).not.toContain("<img");
    expect(linkless.html).not.toContain("http");
    const withLink =
      kind === "message_received"
        ? messageDigestMail(2, { locale, webUrl: "https://app.example.com" })
        : kind === "candidacy_stage_changed"
          ? candidacyStageChangedMail("offered", { locale, webUrl: "https://app.example.com" })
          : notificationMailFor(kind, { locale, webUrl: "https://app.example.com" });
    // The link line becomes one button with the same URL verbatim below it.
    expect(withLink.html.match(/<a /g)).toHaveLength(1);
    expect(withLink.html.split("https://app.example.com").length).toBeGreaterThanOrEqual(3);
  });

  it.each(SUPPORTED_LOCALES)("%s digest formats ICU singular/plural counts", (locale) => {
    const singular = messageDigestMail(1, { locale });
    const plural = messageDigestMail(2, { locale });
    expect(singular.text).toContain("1");
    expect(plural.text).toContain("2");
    expect(singular.text).not.toBe(plural.text);
  });

  it.each(SUPPORTED_LOCALES)("%s keeps the shared landing path", (locale) => {
    const mail = notificationMailFor("interview_schedule_updated", {
      locale,
      webUrl: "https://app.example.com/",
    });
    expect(mail.text).toContain("https://app.example.com/decisions");
    expect(mail.text).not.toContain("com//");
  });

  it.each(SUPPORTED_LOCALES)("%s links only to the configured app origin", (locale) => {
    const landingPath = "/decisions?tab=match";
    const render = (webUrl?: string) =>
      notificationMailFor("proposal_received", {
        locale,
        landingPath,
        ...(webUrl !== undefined && { webUrl }),
      });
    const plain = render();
    expectPreferenceLineWithoutLink(plain.text.split("\n"));
    for (const value of [
      "",
      "   ",
      "invalid",
      "https:jobs",
      "https:///app",
      "https://host:bad",
      "ftp://operator.example",
      "https://user@operator.example",
    ]) {
      expect(render(value)).toEqual(plain);
    }
    for (const [value, origin] of [
      ["https://operator.example", "https://operator.example"],
      ["https://operator.example/", "https://operator.example"],
      [" http://localhost:3010/app?q=1#top ", "http://localhost:3010"],
    ] as const) {
      const mail = render(value);
      const link = origin + landingPath;
      expect(mail.text).toContain(link);
      expect(mail.text.replace(`${link}\n\n`, "")).toBe(plain.text);
      expect(mail.html).toContain(`href="${link}"`);
      expect(mail.html).toBe(render(origin).html);
    }
  });

  it.each(CASES)("%s/%s closes with the preference line above the signature", (locale, kind) => {
    const mail = render(locale, kind);
    const lines = mail.text.split("\n");
    expect(lines.at(-1)).toBe("matchwire");
    expect(lines.at(-2)).toBe("--");
    // The line hands back the off switch (ADR-0163) and carries no link, so a
    // self-host without a public web URL still reads as a true sentence.
    expectPreferenceLineWithoutLink(lines);
  });

  it.each(SUPPORTED_LOCALES)("%s: no notification mail carries a dash", (locale) => {
    const mails = [
      ...CANDIDATE_NOTIFICATION_MAIL_KINDS.map((kind) => render(locale, kind)),
      ...STAFF_NOTIFICATION_RECIPIENT_KINDS.map((kind) => renderStaff(locale, kind)),
      ...[1, 2].map((count) => proposalMail(count, { locale })),
      ...[1, 2].map((count) => messageDigestMail(count, { locale })),
      ...[1, 2].map((count) => staffMessageDigestMail(count, { locale })),
      ...EXTERNAL_STAGE_ARMS.map((arm) => candidacyStageChangedMail(arm, { locale })),
      // The lines that the slot-timed and cancellation mails add below a body.
      interviewScheduleConfirmedMail("14:00 JST", {
        locale,
        dayOfContact: {
          phone: "090-1234-5678",
          email: "interviewer@example.com",
          note: "front desk",
        },
      }),
      interviewCancelledMail({ startsAt: "14:00 JST", organizationName: "matchwire" }, { locale }),
      staffInterviewCancelledMail(
        { startsAt: "14:00 JST", candidateName: "Aoki", availabilityNote: "weekday mornings" },
        { locale },
      ),
    ];
    // The calendar attachment travels with the mail, so its two titles and two sentences count.
    const attachments = [
      { jobTitle: "Founding Engineer", status: "confirmed" as const },
      { jobTitle: null, status: "cancelled" as const },
    ].map(({ jobTitle, status }) =>
      interviewSlotIcsContent({ jobTitle, organizationName: "matchwire" }, { locale, status }),
    );
    const texts = [
      ...mails.flatMap((mail) => [mail.subject, mail.text]),
      ...attachments.flatMap((content) => [content.summary, content.description]),
    ];
    for (const text of texts) expect(text).not.toMatch(/[—―–]/);
  });

  it("message_received remains digest-only", () => {
    expect(() => notificationMailFor("message_received")).toThrow(/digest/);
  });

  it("candidacy_stage_changed is arm-split: the immediate renderer refuses it", () => {
    expect(() => notificationMailFor("candidacy_stage_changed")).toThrow(/arm/);
  });

  it("the external stage arms are exactly the canon's non-announcement arms (ADR-0147)", () => {
    const workArms = Object.entries(NOTIFICATION_WORK_CLASS.candidacy_stage_changed)
      .filter(([, workClass]) => workClass !== "announcement")
      .map(([arm]) => arm)
      .sort();
    expect([...EXTERNAL_STAGE_ARMS].sort()).toEqual(workArms);
  });

  it.each(SUPPORTED_LOCALES)(
    "%s offered/declined carry distinct dedicated copy — the retired all-arm progress copy is gone",
    (locale) => {
      const offered = candidacyStageChangedMail("offered", { locale });
      const declined = candidacyStageChangedMail("declined", { locale });
      expect(offered.subject.trim().length).toBeGreaterThan(0);
      expect(declined.subject.trim().length).toBeGreaterThan(0);
      expect(offered.subject).not.toBe(declined.subject);
      expect(offered.text).not.toBe(declined.text);
      // A decline must never read as a step forward.
      for (const retired of ["選考が進みました", "moved forward", "有新进展", "有新進展"]) {
        expect(offered.subject).not.toContain(retired);
        expect(declined.subject).not.toContain(retired);
        expect(declined.text).not.toContain(retired);
      }
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "%s sends only the first line of the offer mail in a push",
    (locale) => {
      const landingPath = "/engagements/22222222-2222-4222-8222-222222222222";
      const options = { locale, landingPath, webUrl: "https://app.example.com" };
      const mail = candidacyStageChangedMail("offered", options);
      const push = renderPushPayload("candidacy_stage_changed", "ref", {
        ...options,
        stageArm: "offered",
      });
      expect(push.body).toBe(mail.text.split("\n")[0]);
      expect(push.body.trim()).not.toBe("");
      expect(push.url).toBe(options.webUrl + landingPath);
    },
  );

  it("a resolved landing path overrides the fallback link line", () => {
    const mail = candidacyStageChangedMail("offered", {
      locale: "ja",
      webUrl: "https://app.example.com",
      landingPath: "/engagements/22222222-2222-4222-8222-222222222222",
    });
    expect(mail.text).toContain(
      "https://app.example.com/engagements/22222222-2222-4222-8222-222222222222",
    );
    const fallback = candidacyStageChangedMail("offered", {
      locale: "ja",
      webUrl: "https://app.example.com",
    });
    expect(fallback.text).toContain("https://app.example.com/decisions");
  });

  it.each(SUPPORTED_LOCALES)(
    "%s digest lands on /decisions directly — the retired index URL appears nowhere",
    (locale) => {
      const mail = messageDigestMail(2, { locale, webUrl: "https://app.example.com/" });
      expect(mail.text).toContain("https://app.example.com/decisions");
      expect(mail.text).not.toContain("/scouts");
    },
  );

  it("unsupported out-of-band locale values fail closed to en", () => {
    expect(resolveNotificationLocale("fr")).toBe("en");
    expect(resolveNotificationLocale("es")).toBe("en");
    expect(resolveNotificationLocale("de")).toBe("en");
    expect(notificationMailFor("mutual_interest").subject).toBe("It's a mutual match");
  });

  it("keeps Taiwan Traditional copy independent from Simplified Chinese", () => {
    const traditional = candidacyStageChangedMail("declined", { locale: "zh-Hant" });
    const simplified = candidacyStageChangedMail("declined", { locale: "zh-Hans" });
    expect(traditional).not.toEqual(simplified);
    expect(`${traditional.subject}${traditional.text}`).toMatch(/[應請選徵]/);
  });
});

describe("interview reminder mail", () => {
  const startsAt = new Date("2026-08-01T05:00:00.000Z");

  it.each(SUPPORTED_LOCALES)(
    "%s includes the formatted start line above the landing link",
    (locale) => {
      const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", locale);
      const mail = interviewReminderMail(formatted, { locale, webUrl: "https://app.example.com" });
      expect(mail.text).toContain(formatted);
      expect(mail.text).toContain("https://app.example.com/");
      expect(mail.text.indexOf(formatted)).toBeLessThan(mail.text.indexOf("https://"));
    },
  );

  it("renders the start in the recipient's zone when set", () => {
    const tokyo = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
    expect(tokyo).toContain("14:00");
    expect(tokyo).toContain("JST");
  });

  it("labels the fallback zone explicitly when the recipient has none", () => {
    const utc = formatInterviewStartTime(startsAt, null, "en");
    expect(utc).toContain("05:00");
    expect(utc).toContain("UTC");
  });

  it("falls back to labeled UTC for a stored zone Intl no longer recognizes", () => {
    const garbage = formatInterviewStartTime(startsAt, "Not/AZone", "en");
    expect(garbage).toContain("05:00");
    expect(garbage).toContain("UTC");
  });

  it("the generic renderer stays time-free (the push payload's minimal reach signal)", () => {
    const generic = notificationMailFor("interview_reminder", { locale: "ja" });
    expect(generic.subject).toBe("面接の予定が近づいています");
    expect(generic.text).not.toContain("開始予定");
  });
});

describe("interview slot nudge mail", () => {
  const startsAt = new Date("2026-08-01T05:00:00.000Z");

  it.each(SUPPORTED_LOCALES)(
    "%s response nudge includes the formatted start line above the /decisions landing link",
    (locale) => {
      const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", locale);
      const mail = interviewSlotNudgeMail("interview_slot_response_nudge", formatted, {
        locale,
        webUrl: "https://app.example.com",
      });
      expect(mail.subject.trim().length).toBeGreaterThan(0);
      expect(mail.text).toContain(formatted);
      expect(mail.text).toContain("https://app.example.com/decisions");
      expect(mail.text.indexOf(formatted)).toBeLessThan(mail.text.indexOf("https://"));
    },
  );

  it("keeps the two nudge kinds' copy distinct (response asks the candidate, confirmation asks the owner — staff voice)", () => {
    const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
    const response = interviewSlotNudgeMail("interview_slot_response_nudge", formatted, {
      locale: "ja",
    });
    const confirmation = staffInterviewStartMail("interview_slot_confirmation_nudge", formatted, {
      locale: "ja",
    });
    expect(response.subject).not.toBe(confirmation.subject);
    expect(response.text).toContain("応答");
    expect(confirmation.text).toContain("確定");
  });
});

describe("interview debrief mail", () => {
  it("the candidate ja/zh initial mails ask how the interview felt; the staff entries are untouched", () => {
    // The candidate voice asks the question the shipped promise makes
    // (only the candidate knows how the interview felt).
    expect(notificationMailFor("interview_completed", { locale: "ja" }).subject).toBe(
      "面接の手応えはいかがでしたか",
    );
    for (const locale of ["zh-Hans", "zh-Hant"] as const) {
      expect(notificationMailFor("interview_completed", { locale }).subject).not.toContain("辛苦");
    }
    // The staff voice keeps its factual wording — the polish is candidate-only.
    const staff = staffNotificationMailFor("interview_completed", { locale: "ja" });
    expect(staff.subject).toBe("面接が行われました");
    expect(staff.text).toContain("担当する選考の面接が行われました。");
  });

  it("every locale carries a debrief entry distinct from the initial ask, landing on the continue card's fallback", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const debrief = notificationMailFor("interview_debrief_reminder", {
        locale,
        webUrl: "https://app.example.com",
      });
      const initial = notificationMailFor("interview_completed", {
        locale,
        webUrl: "https://app.example.com",
      });
      expect(debrief.subject, locale).not.toBe(initial.subject);
      expect(debrief.text, locale).toContain("https://app.example.com/decisions");
    }
  });
});

describe("staff mail catalog", () => {
  it.each(STAFF_CASES)("%s/%s renders a non-empty staff-voice subject and body", (locale, kind) => {
    const mail = renderStaff(locale, kind);
    expect(mail.subject.trim().length).toBeGreaterThan(0);
    expect(mail.text.trim().length).toBeGreaterThan(0);
    expect(mail.text).not.toContain("http");
    expect(mail.html).toContain("<!doctype html>");
  });

  it.each(STAFF_CASES)(
    "%s/%s closes with the preference line above the signature",
    (locale, kind) => {
      const mail = renderStaff(locale, kind);
      const lines = mail.text.split("\n");
      expect(lines.at(-1)).toBe("matchwire");
      expect(lines.at(-2)).toBe("--");
      const preference = lines.at(-4) ?? "";
      expect(preference.trim().length).toBeGreaterThan(0);
      expect(preference).not.toContain("http");
    },
  );

  it("keeps a SEPARATE staff entry for every shared kind — the candidate wording is never reused", () => {
    for (const kind of [
      "mutual_interest",
      "interview_schedule_updated",
      "interview_reminder",
      "interview_completed",
    ] as const) {
      const staff = staffNotificationMailFor(kind, { locale: "ja" });
      const candidate = notificationMailFor(kind, { locale: "ja" });
      expect(staff.text, kind).not.toBe(candidate.text);
    }
    // The digest wording is legitimately realm-neutral; the entries stay
    // separate and the LANDING is what differs (/messages vs /decisions).
    expect(
      staffMessageDigestMail(2, { locale: "ja", webUrl: "https://app.example.com" }).text,
    ).not.toBe(messageDigestMail(2, { locale: "ja", webUrl: "https://app.example.com" }).text);
  });

  it("staff digest is digest-only and formats ICU counts", () => {
    expect(() => staffNotificationMailFor("message_received")).toThrow(/digest/);
    for (const locale of SUPPORTED_LOCALES) {
      const singular = staffMessageDigestMail(1, { locale });
      const plural = staffMessageDigestMail(2, { locale });
      expect(singular.text).toContain("1");
      expect(plural.text).toContain("2");
      expect(singular.text).not.toBe(plural.text);
    }
  });

  it("staff landings ride the ROW's fallback: a folded slot kind links to /org/decisions, the digest to /messages", () => {
    const folded = staffNotificationMailFor("interview_slot_responded", {
      locale: "ja",
      webUrl: "https://app.example.com",
    });
    expect(folded.text).toContain("https://app.example.com/org/decisions");
    const digest = staffMessageDigestMail(3, { locale: "en", webUrl: "https://app.example.com" });
    expect(digest.text).toContain("https://app.example.com/messages");
  });

  it("staffInterviewStartMail appends the start line for the reminder and the confirmation nudge", () => {
    const startsAt = new Date("2026-08-01T05:00:00.000Z");
    for (const kind of ["interview_reminder", "interview_slot_confirmation_nudge"] as const) {
      const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
      const mail = staffInterviewStartMail(kind, formatted, {
        locale: "ja",
        webUrl: "https://app.example.com",
      });
      expect(mail.text).toContain(formatted);
      expect(mail.text.indexOf(formatted)).toBeLessThan(mail.text.indexOf("https://"));
      // The plain renderer stays time-free (the push payload's reach signal).
      expect(staffNotificationMailFor(kind, { locale: "ja" }).text).not.toContain("開始予定");
    }
  });

  it("the confirmation nudge's hiring-side copy moved verbatim from the candidate catalog", () => {
    const mail = staffNotificationMailFor("interview_slot_confirmation_nudge", { locale: "ja" });
    expect(mail.subject).toBe("受諾済みの面接候補日時が確定待ちです");
    expect(mail.text).toContain(
      "候補者が受諾した面接候補日時が開始時刻に近づいていますが、まだ確定されていません。",
    );
  });
});

describe("the company in a staff mail", () => {
  const COMPANY_LINES = {
    en: [
      "Company: Aoba Instruments",
      "Log in with the address that received this email, then open the link.",
    ],
    ja: [
      "会社: Aoba Instruments",
      "リンクは、このメールが届いたアドレスでログインしてから開いてください。",
    ],
    "zh-Hans": ["公司：Aoba Instruments", "请先用收到此邮件的邮箱地址登录，再打开链接。"],
    "zh-Hant": ["公司：Aoba Instruments", "請先以收到此郵件的電子郵件地址登入，再開啟連結。"],
  } as const;

  it.each(SUPPORTED_LOCALES)(
    "%s: the first line names it, a line above the link says how to log in, and the rest stays",
    (locale) => {
      const options = { locale, webUrl: "https://app.example.com" };
      const named = { ...options, organizationName: "Aoba\nInstruments" };
      const [company, login] = COMPANY_LINES[locale];
      const plain = staffInterviewStartMail("interview_reminder", "14:00 JST", options);
      const mail = staffInterviewStartMail("interview_reminder", "14:00 JST", named);
      const [body, start, ...rest] = plain.text.split("\n\n");
      expect(mail.subject).toBe(plain.subject);
      expect(mail.text.split("\n\n")).toEqual([company, body, start, login, ...rest]);
      // Without a link there is nothing to open.
      const linkless = staffMessageDigestMail(2, { locale, organizationName: "Aoba Instruments" });
      expect(linkless.text).toBe(`${company}\n\n${staffMessageDigestMail(2, { locale }).text}`);
    },
  );

  it("a push cuts a long name by characters, a mail keeps it", () => {
    const name = `${"𠮷".repeat(40)}野`;
    expect(pushCompanyLine("𠮷".repeat(40), "ja")).toBe(`会社: ${"𠮷".repeat(40)}`);
    expect(pushCompanyLine(name, "ja")).toBe(`会社: ${"𠮷".repeat(39)}…`);
    expect(
      staffNotificationMailFor("mutual_interest", { locale: "ja", organizationName: name }).text,
    ).toContain(name);
  });
});

describe("interviewSlotIcsContent", () => {
  const values = { jobTitle: "Founding Engineer", organizationName: "matchwire" };

  it("uses interview terminology for candidacy slots in every locale", () => {
    expect(interviewSlotIcsContent(values, { locale: "en" }).summary).toBe(
      "Interview: Founding Engineer at matchwire",
    );
    expect(interviewSlotIcsContent(values, { locale: "ja" }).summary).toBe(
      "面接: matchwireのFounding Engineer",
    );
    expect(interviewSlotIcsContent(values, { locale: "ja" }).summary).not.toContain("面談");
    expect(interviewSlotIcsContent(values, { locale: "zh-Hans" }).summary).toContain("面试");
    expect(interviewSlotIcsContent(values, { locale: "zh-Hant" }).summary).toContain("面試");
  });

  it("appends the room link to the description only when a url is given", () => {
    const withUrl = interviewSlotIcsContent(values, {
      locale: "en",
      url: "https://app.example.com/engagements/j1",
    });
    expect(withUrl.description).toContain("https://app.example.com/engagements/j1");
    const withoutUrl = interviewSlotIcsContent(values, { locale: "en" });
    expect(withoutUrl.description).not.toContain("http");
    expect(withoutUrl.description).not.toBe("");
  });
});

describe("interviewScheduleConfirmedMail", () => {
  it("keeps the interview_schedule_updated subject and appends the start-time line", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const mail = interviewScheduleConfirmedMail("Mon, Aug 10, 2026 at 14:00 JST", { locale });
      expect(mail.subject).toBe(
        notificationMailFor("interview_schedule_updated", { locale }).subject,
      );
      expect(mail.text).toContain("Mon, Aug 10, 2026 at 14:00 JST");
    }
  });

  const contact = {
    phone: "090-1234-5678",
    email: "interviewer@example.com",
    note: "Direct line to the interviewer",
  };
  const contactText = "090-1234-5678 / interviewer@example.com (Direct line to the interviewer)";
  const DAY_OF_CONTACT_LINE: Record<SupportedLocale, string> = {
    en: `Their day-of contact: ${contactText}`,
    ja: `先方の当日連絡先: ${contactText}`,
    "zh-Hans": `对方当天的联系方式：${contactText}`,
    "zh-Hant": `對方當天的聯絡方式：${contactText}`,
  };

  it("puts the day-of contact line right after the start line in every locale, and no line without one (ADR-0217)", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const withContact = interviewScheduleConfirmedMail("14:00 JST", {
        locale,
        dayOfContact: contact,
      });
      const lines = withContact.text.split("\n");
      const startIndex = lines.findIndex((line) => line.includes("14:00 JST"));
      expect(startIndex).toBeGreaterThan(0);
      expect(lines[startIndex + 1]).toBe(DAY_OF_CONTACT_LINE[locale]);
      for (const options of [{ locale }, { locale, dayOfContact: null }]) {
        const without = interviewScheduleConfirmedMail("14:00 JST", options);
        expect(without.text).not.toContain(contactText);
        expect(without.text).not.toContain(DAY_OF_CONTACT_LINE[locale].split(":")[0]);
      }
    }
  });

  it("the cancellation mail stays contact-free (the generic renderer has no seat for it)", () => {
    const cancelled = notificationMailFor("interview_schedule_updated", { locale: "ja" });
    expect(cancelled.text).not.toContain("当日連絡先");
  });
});

describe("interview cancelled mails (product canon §3 8)", () => {
  const SUBJECT: Record<SupportedLocale, string> = {
    en: "An interview was cancelled",
    ja: "面談が取り消されました",
    "zh-Hans": "面谈已取消",
    "zh-Hant": "面談已取消",
  };

  it("the candidate mail says when, with whom and who cancelled, and that the next schedule comes from the company — the generic entry keeps the same subject without names", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const mail = interviewCancelledMail(
        { startsAt: "Mon, Aug 10, 2026 at 14:00 JST", organizationName: "Example Industries" },
        { locale, webUrl: "https://app.example.com" },
      );
      expect(mail.subject).toBe(SUBJECT[locale]);
      expect(mail.text).toContain("Mon, Aug 10, 2026 at 14:00 JST");
      expect(mail.text).toContain("Example Industries");
      expect(mail.text).toContain("https://app.example.com/decisions");
      const generic = notificationMailFor("interview_cancelled", { locale });
      expect(generic.subject).toBe(SUBJECT[locale]);
      expect(generic.text).not.toContain("Example Industries");
    }
    expect(
      interviewCancelledMail(
        { startsAt: "Aug 10 at 14:00", organizationName: "Example Industries" },
        { locale: "ja" },
      ).text.split("\n")[0],
    ).toBe(
      "Aug 10 at 14:00のExample Industriesとの面談は、Example Industriesが取り消しました。次の日程は会社から届きます。",
    );
    // No reason is asked, so none is printed.
    expect(interviewCancelledMail({ startsAt: "x", organizationName: "y" }).text).not.toMatch(
      /reason|理由/,
    );
  });

  it("the staff mail names the candidate and lands on the schedule card; the availability note rides as a quoted line only when present", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const withNote = staffInterviewCancelledMail(
        {
          startsAt: "Mon, Aug 10, 2026 at 14:00 JST",
          candidateName: "Taro Candidate",
          availabilityNote: "Weekday evenings",
        },
        { locale, webUrl: "https://app.example.com" },
      );
      expect(withNote.subject).toBe(SUBJECT[locale]);
      expect(withNote.text).toContain("Taro Candidate");
      expect(withNote.text).toContain("Mon, Aug 10, 2026 at 14:00 JST");
      expect(withNote.text).toContain("Weekday evenings");
      expect(withNote.text).toContain("https://app.example.com/org/decisions");
      const without = staffInterviewCancelledMail(
        { startsAt: "14:00", candidateName: "Taro Candidate", availabilityNote: null },
        { locale },
      );
      expect(without.text).not.toContain("Weekday evenings");
      expect(without.text.split("\n").length).toBe(withNote.text.split("\n").length - 4);
      const generic = staffNotificationMailFor("interview_cancelled", { locale });
      expect(generic.subject).toBe(SUBJECT[locale]);
      expect(generic.text).not.toContain("Taro Candidate");
    }
    const ja = staffInterviewCancelledMail(
      {
        startsAt: "Aug 10 at 14:00",
        candidateName: "Taro Candidate",
        availabilityNote: "Weekday evenings",
      },
      { locale: "ja" },
    ).text.split("\n");
    expect(ja[0]).toBe(
      "Aug 10 at 14:00のTaro Candidateさんとの面談は、Taro Candidateさんが取り消しました。新しい候補日を出すか、見送るかを、決めることに置きました。",
    );
    expect(ja[2]).toBe("Taro Candidateさんの都合のいい時間帯: 「Weekday evenings」");
  });

  it("the calendar CANCEL's description is the cancellation sentence in every locale, never the confirmed one", () => {
    const values = { jobTitle: "Founding Engineer", organizationName: "matchwire" };
    for (const locale of SUPPORTED_LOCALES) {
      const confirmed = interviewSlotIcsContent(values, { locale });
      const cancelled = interviewSlotIcsContent(values, { locale, status: "cancelled" });
      expect(cancelled.summary).toBe(confirmed.summary);
      expect(cancelled.description).not.toBe(confirmed.description);
      expect(cancelled.description.split("\n")).toHaveLength(1);
    }
    expect(interviewSlotIcsContent(values, { locale: "ja", status: "cancelled" }).description).toBe(
      "この面談は取り消されました。次の日程は会社から届きます。",
    );
  });
});

describe("interviewSlotIcsContent day-of contact line (ADR-0217)", () => {
  const values = { jobTitle: "Founding Engineer", organizationName: "matchwire" };
  const contact = { email: "interviewer@example.com" };

  it("sits between the fixed sentence and the room link, in every locale; absent without one", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const { description } = interviewSlotIcsContent(values, {
        locale,
        url: "https://app.example.com/engagements/j1",
        dayOfContact: contact,
      });
      const lines = description.split("\n");
      expect(lines).toHaveLength(3);
      expect(lines[1]).toContain("interviewer@example.com");
      expect(lines[2]).toBe("https://app.example.com/engagements/j1");
      const silent = interviewSlotIcsContent(values, { locale, dayOfContact: null });
      expect(silent.description.split("\n")).toHaveLength(1);
    }
    expect(
      interviewSlotIcsContent(values, { locale: "ja", dayOfContact: contact }).description,
    ).toBe("確定した日程はmatchwireで確認できます。\n先方の当日連絡先: interviewer@example.com");
  });
});

describe("interviewSlotEventReservation", () => {
  const base = {
    status: "confirmed" as const,
    reservationNumber: "mw-slot-5aee35b8-93a4-4a44-90fc-6ab0c5a05c68@matchwire",
    underName: "Taro Candidate",
    eventName: "Interview for Founding Engineer at matchwire",
    startsAt: new Date("2026-08-01T10:00:00.000Z"),
    endsAt: new Date("2026-08-01T11:00:00.000Z"),
    url: "https://app.example.com/engagements/j1",
  };

  it("builds a confirmed EventReservation from the ICS materials", () => {
    expect(interviewSlotEventReservation(base)).toEqual({
      "@context": "https://schema.org",
      "@type": "EventReservation",
      reservationNumber: base.reservationNumber,
      reservationStatus: "https://schema.org/ReservationConfirmed",
      underName: { "@type": "Person", name: "Taro Candidate" },
      reservationFor: {
        "@type": "Event",
        name: base.eventName,
        startDate: "2026-08-01T10:00:00.000Z",
        endDate: "2026-08-01T11:00:00.000Z",
        location: { "@type": "VirtualLocation", url: base.url },
      },
    });
  });

  it("cancelled flips only the reservationStatus", () => {
    const cancelled = interviewSlotEventReservation({ ...base, status: "cancelled" });
    expect(cancelled.reservationStatus).toBe("https://schema.org/ReservationCancelled");
    expect(cancelled.reservationFor).toEqual(interviewSlotEventReservation(base).reservationFor);
  });

  it("omits endDate without an end instant and location without a room link", () => {
    const sparse = interviewSlotEventReservation({ ...base, endsAt: null, url: null });
    expect(sparse.reservationFor).toEqual({
      "@type": "Event",
      name: base.eventName,
      startDate: "2026-08-01T10:00:00.000Z",
    });
  });
});

describe("values another person wrote stay on one line (ADR-0164)", () => {
  // Each break a mail client may draw, alone between two characters, and
  // one run of breaks with whitespace around it.
  const BROKEN =
    "Weekday evenings\rhttps://example.com/elsewhere\vSaturday\fmorning\navailable\u2028OK\u2029morning \r\n\n night\u0085available";
  const FOLDED =
    "Weekday evenings https://example.com/elsewhere Saturday morning available OK morning night available";

  it.each(SUPPORTED_LOCALES)(
    "%s: the availability note, the candidate name and the day-of contact note keep the mail's lines, with and without a link",
    (locale) => {
      for (const webUrl of [undefined, "https://app.example.com"]) {
        const cancelled = (note: string, candidateName: string) =>
          staffInterviewCancelledMail(
            { startsAt: "14:00 JST", candidateName, availabilityNote: note },
            { locale, webUrl },
          );
        const broken = cancelled(BROKEN, "Alex\nLee");
        expect(broken).toEqual(cancelled(FOLDED, "Alex Lee"));
        expect(broken.text.split("\n")).toHaveLength(
          cancelled("Weekday evenings", "Alex Lee").text.split("\n").length,
        );
        expect(broken.html.match(/<a /g) ?? []).toHaveLength(webUrl === undefined ? 0 : 1);

        const confirmed = (note: string) =>
          interviewScheduleConfirmedMail("14:00 JST", {
            locale,
            webUrl,
            dayOfContact: { phone: "090-1234-5678", note },
          });
        expect(confirmed(BROKEN)).toEqual(confirmed(FOLDED));
        expect(confirmed(BROKEN).html.split("<br />")).toHaveLength(
          confirmed("Weekday evenings").html.split("<br />").length,
        );
      }
    },
  );
});

function argumentNames(message: string) {
  const names = new Set<string>();
  function visit(elements: ReturnType<typeof parse>) {
    for (const element of elements) {
      if (element.type === TYPE.literal || element.type === TYPE.pound) continue;
      if (element.type === TYPE.tag) {
        visit(element.children);
        continue;
      }
      names.add(element.value);
      if (element.type === TYPE.select || element.type === TYPE.plural) {
        for (const option of Object.values(element.options)) visit(option.value);
      }
    }
  }
  visit(parse(message));
  return names;
}

function checkMessage(message: string, ...args: string[]) {
  expect(message.trim()).not.toBe("");
  expect(argumentNames(message)).toEqual(new Set(args));
}

it.each(SUPPORTED_LOCALES)(
  "%s has exactly the notification messages and arguments used by each renderer",
  (locale) => {
    const catalog = notifications[locale];
    expect(Object.keys(catalog).sort()).toEqual([
      "availability",
      "calendar",
      "cancelled",
      "candidate",
      "company",
      "companyLogin",
      "contact",
      "preference",
      "sms",
      "staff",
      "stage",
      "start",
    ]);
    expect(Object.keys(catalog.stage).sort()).toEqual([...EXTERNAL_STAGE_ARMS].sort());
    for (const entry of Object.values(catalog.stage)) {
      expect(Object.keys(entry).sort()).toEqual(["body", "subject"]);
      checkMessage(entry.subject);
      checkMessage(entry.body);
    }
    checkMessage(catalog.start, "startsAt");
    checkMessage(catalog.contact, "contact");
    checkMessage(catalog.availability, "candidateName", "note");
    checkMessage(catalog.company, "organizationName");
    checkMessage(catalog.companyLogin);
    checkMessage(catalog.sms, "startsAt");
    expect(Object.keys(catalog.cancelled).sort()).toEqual(["candidate", "staff"]);
    checkMessage(catalog.cancelled.candidate, "organizationName", "startsAt");
    checkMessage(catalog.cancelled.staff, "candidateName", "startsAt");
    const { calendar } = catalog;
    expect(Object.keys(calendar).sort()).toEqual([
      "description",
      "descriptionCancelled",
      "summaryInterviewAgreedTerms",
      "summaryInterviewJob",
    ]);
    checkMessage(calendar.summaryInterviewAgreedTerms, "organizationName");
    checkMessage(calendar.summaryInterviewJob, "organizationName", "jobTitle");
    for (const literal of [catalog.preference, calendar.description, calendar.descriptionCancelled])
      expect(literal.trim()).not.toBe("");
    for (const voice of ["candidate", "staff"] as const) {
      const kinds =
        voice === "candidate"
          ? CANDIDATE_NOTIFICATION_MAIL_KINDS.filter((kind) => kind !== "candidacy_stage_changed")
          : STAFF_NOTIFICATION_RECIPIENT_KINDS;
      expect(Object.keys(catalog[voice]).sort()).toEqual([...kinds].sort());
      for (const [kind, entry] of Object.entries(catalog[voice])) {
        expect(Object.keys(entry).sort()).toEqual(["body", "subject"]);
        checkMessage(entry.subject);
        const args =
          kind === "proposal_received"
            ? ["proposalCount"]
            : kind === "message_received"
              ? ["messageCount"]
              : [];
        checkMessage(entry.body, ...args);
      }
    }
  },
);
