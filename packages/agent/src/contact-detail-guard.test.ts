import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { carriesContactDetail } from "./contact-detail-guard";

/** What a note may write around a number: opening hours, the next sentence, a signature's next line. */
const SURROUNDINGS: ReadonlyArray<[before: string, after: string]> = [
  ["ご連絡は", "までお願いします。"],
  ["お電話は", "（10:00〜19:00）までお願いします。"],
  ["電話：", "（9時〜18時）"],
  ["候補 太郎\n", "\n2018-2024年 ペイメント社"],
  ["2019-04-01 ", " - 10時以降"],
  ["1:", ""],
  ["Reach me at ", "."],
  ["My contact is ", ". 7 years of on-call fit the role."],
  ["Call me at ", " 9am-6pm."],
];

describe("carriesContactDetail", () => {
  it.each([
    "090-1234-5678",
    "09012345678",
    "090 1234 5678",
    "０９０－１２３４－５６７８",
    "０９０ー１２３４ー５６７８",
    "090‐1234‐5678",
    "090–1234—5678",
    "090−1234−5678",
    "０９０　１２３４　５６７８",
    "090 - 1234 - 5678",
    "090-12345678",
    "090.1234.5678",
    "090・1234・5678",
    "090─1234─5678",
    "090  -  1234  -  5678",
    "0901234-5678",
    "0120-123456",
    "07700 900123",
    "010-1234-5678",
    "03-1234-5678",
    "(03) 1234-5678",
    "03(1234)5678",
    "0312345678",
    "0120-123-456",
    "0800-123-4567",
    "+81 90-1234-5678",
    "+81 (0)90-1234-5678",
    "＋８１９０１２３４５６７８",
    "+1 415 555 0123",
    "(415) 555-0123",
    "415-555-0123",
    "415.555.0123",
    "415–555–0123",
    "415 - 555 - 0123",
    "(415)-555-0123",
    "1-415-555-0123",
    "Tel.415-555-0123",
    "taro@example.com",
    "TARO@EXAMPLE.COM",
    "taro.koho+job@mail.example.co.jp",
    "ｔａｒｏ＠ｅｘａｍｐｌｅ．ｃｏｍ",
    "taro @ example.com",
  ])("blocks contact detail case %# regardless of surrounding text", (contact) => {
    for (const [before, after] of SURROUNDINGS) {
      expect(carriesContactDetail(before + contact + after), before + contact + after).toBe(true);
    }
  });

  it.each([
    "2019年から7年、決済基盤の運用を担当しました。",
    "2018-2024年はペイメント社に在籍しました。",
    "2018年4月〜2024年3月に運用を担当しました。",
    "2019-04-01から2024-03-31まで担当しました。",
    "01-04-2019 - 31-03-2024の在籍です。",
    "04.2019-03.2024の在籍です。",
    "2019/04/01-2024/03/31の在籍です。",
    "04.2019〜2024年の在籍です。",
    "勤務は10:00-19:00（2018-2024年）でした。",
    "20190401-20240331の在籍です。",
    "年収900万円の求人を拝見しました。",
    "年収6,000,000円〜9,000,000円の求人を拝見しました。",
    "年収6000000-9000000円の求人を拝見しました。",
    "月間1200000000件の決済を扱う基盤です。",
    "営業時間は10:00-19:00でしょうか。",
    "勤務は09:00〜18:00、休憩は12:00-13:00でしょうか。",
    "勤務は0900-1800でしょうか。",
    "勤務は0900-1800、0900-1800 10名の体制でした。",
    "10-20名のチームを率いました。",
    "可用性99.95%、応答0.0123456789秒を保ちました。",
    "求人番号13010-12345678を拝見しました。",
    "求人番号01010-12345678を拝見しました。",
    "求人番号09012345678901を拝見しました。",
    "求人JOB-20240101-001を拝見しました。",
    "求人番号2024-0123456789を拝見しました。",
    "求人番号234-567-89012を拝見しました。",
    "求人番号1234-567-8901を拝見しました。",
    "01.04.2019 10:00の公開から追っていました。",
    "C++17（2018-2024年）で決済基盤を開発しました。",
    "売上を+12000000円伸ばしました。",
    "Posting REQ-2024-001234 caught my interest.",
    "I ran 24/7 on-call for 3 teams across 2 regions from 2018 to 2024.",
    "ISO 27001:2022とRFC 2119に沿って運用しました。",
    "社内の@sre.teamで受けていました。",
    "決済基盤のSREとして@types/nodeの保守もしました。",
  ])("allows an ordinary note (case %#)", (note) => {
    expect(carriesContactDetail(note)).toBe(false);
  });

  it("stops a mobile number however its groups are spaced and whichever hyphen joins them", () => {
    const gap = fc.constantFrom(
      "",
      "-",
      " ",
      "　",
      "－",
      "ー",
      "‐",
      "‑",
      "–",
      "—",
      "−",
      ".",
      " - ",
    );
    const digits = (length: number) =>
      fc.array(fc.integer({ min: 0, max: 9 }), { minLength: length, maxLength: length });
    fc.assert(
      fc.property(
        fc.constantFrom("050", "060", "070", "080", "090"),
        gap,
        digits(4),
        gap,
        digits(4),
        fc.boolean(),
        (prefix, first, middle, second, last, wide) => {
          const half = prefix + first + middle.join("") + second + last.join("");
          const number = wide
            ? half.replace(/\d/g, (digit) => String.fromCharCode(digit.charCodeAt(0) + 0xfee0))
            : half;
          expect(carriesContactDetail(`電話は${number}です。`)).toBe(true);
        },
      ),
    );
  });

  it("never reads a range of years as a number", () => {
    const year = fc.integer({ min: 1950, max: 2099 });
    fc.assert(
      fc.property(
        year,
        year,
        fc.constantFrom("-", "〜", "~", " - ", "–", "ー"),
        (from, to, mark) => {
          expect(carriesContactDetail(`${from}${mark}${to}年に在籍しました。`)).toBe(false);
        },
      ),
    );
  });
});
