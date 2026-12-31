import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES } from "../i18n/config";
import { localeTestInstance } from "../i18n/test-instance";
import { interestAgoLabel, publishedAgoLabel } from "./published-time";

describe("publishedAgoLabel", () => {
  const now = new Date("2026-08-20T00:00:00Z");
  const atDaysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

  it("clamps future/today and uses the existing day/week/month buckets", () => {
    const t = localeTestInstance("en").t;
    expect(publishedAgoLabel(t, new Date("2026-08-21T00:00:00Z"), "en", now)).toBe("Posted today");
    expect(publishedAgoLabel(t, atDaysAgo(1), "en", now)).toBe("Posted today");
    expect(publishedAgoLabel(t, atDaysAgo(3), "en", now)).toBe("Posted 3 days ago");
    expect(publishedAgoLabel(t, atDaysAgo(14), "en", now)).toBe("Posted 2 weeks ago");
    expect(publishedAgoLabel(t, atDaysAgo(90), "en", now)).toBe("Posted 3 months ago");
  });

  it("authors the wrapper and Intl relative phrase in all four locales", () => {
    const expected = {
      en: "Posted 3 days ago",
      ja: "3日前に掲載",
      "zh-Hans": "3天前发布",
      "zh-Hant": "發布於3 天前",
    } as const;
    for (const locale of SUPPORTED_LOCALES) {
      expect(publishedAgoLabel(localeTestInstance(locale).t, atDaysAgo(3), locale, now)).toBe(
        expected[locale],
      );
    }
  });
});

describe("interestAgoLabel", () => {
  const now = new Date("2026-08-20T00:00:00Z");
  const atDaysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

  it("shares publishedAgoLabel's thresholds and reads a key per verb", () => {
    const t = localeTestInstance("ja").t;
    // 0 or 1 day → today; 2–7 → days; 8–60 → weeks; 61+ → months — the same cuts as the posting age.
    for (const [days, saved, interested] of [
      [0, "今日気になった", "今日興味ありを伝えました"],
      [1, "今日気になった", "今日興味ありを伝えました"],
      [2, "2日前に気になった", "2日前に興味ありを伝えました"],
      [7, "7日前に気になった", "7日前に興味ありを伝えました"],
      [8, "1週間前に気になった", "1週間前に興味ありを伝えました"],
      [60, "9週間前に気になった", "9週間前に興味ありを伝えました"],
      [61, "2か月前に気になった", "2か月前に興味ありを伝えました"],
    ] as const) {
      expect(interestAgoLabel(t, "saved", atDaysAgo(days), "ja", now)).toBe(saved);
      expect(interestAgoLabel(t, "interested", atDaysAgo(days), "ja", now)).toBe(interested);
      // The bucket is the posting age's bucket: same `relative` phrase, different wrapper.
      const posting = publishedAgoLabel(t, atDaysAgo(days), "ja", now);
      expect(saved.replace(/に気になった$|気になった$/, "")).toBe(
        posting.replace(/に掲載$|掲載$/, ""),
      );
    }
    // A future instant clamps to today, as the posting age does.
    expect(interestAgoLabel(t, "saved", new Date("2026-08-21T00:00:00Z"), "ja", now)).toBe(
      "今日気になった",
    );
  });

  it("authors both verbs in all four locales", () => {
    const expected = {
      en: ["Saved 3 days ago", "You told them you're interested 3 days ago"],
      ja: ["3日前に気になった", "3日前に興味ありを伝えました"],
      "zh-Hans": ["3天前已收藏", "3天前已向对方表达感兴趣"],
      "zh-Hant": ["3 天前已收藏", "3 天前已告知對方您有興趣"],
    } as const;
    for (const locale of SUPPORTED_LOCALES) {
      const t = localeTestInstance(locale).t;
      expect(interestAgoLabel(t, "saved", atDaysAgo(3), locale, now)).toBe(expected[locale][0]);
      expect(interestAgoLabel(t, "interested", atDaysAgo(3), locale, now)).toBe(
        expected[locale][1],
      );
    }
  });
});
