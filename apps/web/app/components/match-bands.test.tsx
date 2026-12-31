import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CandidatePostingAssessment } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { MatchBandConditions, MatchBandFit } from "./match-bands";

// The “Inferred:” marker distinguishes inferred values from declared conditions.
const assessment: CandidatePostingAssessment = {
  occupation: "match",
  location: "not_declared",
  salary: "no_row_for_currency",
  workstyle: "inside",
  employment: "match",
};

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<I18nextProvider i18n={jaTestInstance()}>{node}</I18nextProvider>);
}

describe("MatchBandFit and MatchBandConditions on separate rows (R8)", () => {
  it("combines label, interpretation and count in one node without a score in band A", () => {
    const markup = render(<MatchBandFit fit={{ reading: "positive", supports: 3, unknown: 2 }} />);
    expect(markup).toContain('data-testid="match-band-fit"');
    expect(markup).toContain("求人との適合");
    expect(markup).toContain("前向き");
    expect(markup).toContain("合う根拠3・確認2");
    expect(markup).not.toMatch(/\d+(\.\d+)?%/);
  });

  it("shows label, interpretation, confirmation count and scope in separate nodes in band B", () => {
    const markup = render(<MatchBandConditions assessment={assessment} reading="even" />);
    expect(markup).toContain('data-testid="match-band-conditions"');
    expect(markup).toContain("候補者側条件との整合");
    expect(markup).toContain("五分");
    expect(markup).toContain("確認が必要2件");
    expect(markup).toContain('data-testid="match-band-conditions-scope"');
    expect(markup).toContain("本人が宣言した条件だけとの照合です。未確認の項目もあり得ます。");
  });

  it("never combines the two bands into one number", () => {
    const markup = render(
      <>
        <MatchBandFit fit={{ reading: "weak", supports: 1, unknown: 1 }} />
        <MatchBandConditions assessment={assessment} reading="positive" />
      </>,
    );
    // Two band nodes, two readings — never one merged figure.
    expect(markup.match(/data-testid="match-band-/g)?.length).toBe(3); // fit + conditions + scope
    expect(markup).toContain("弱め");
    expect(markup).toContain("前向き");
  });
});

// Read during collection so filesystem latency stays outside each test's timeout.
const PRODUCTION_SOURCES: { path: string; source: string }[] = [];
{
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        if (entry === "node_modules") continue;
        walk(path);
        continue;
      }
      if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
      PRODUCTION_SOURCES.push({ path, source: readFileSync(path, "utf8") });
    }
  };
  walk(join(dirname(fileURLToPath(import.meta.url)), ".."));
}

describe("provenance marker (R12)", () => {
  it("always prefixes inferred fixtures with the inference marker", () => {
    const markup = render(
      <MatchBandConditions assessment={assessment} reading="positive" provenance="inferred" />,
    );
    expect(markup).toContain("推定: 前向き");
  });

  it("omits the marker for the default declared source", () => {
    const markup = render(<MatchBandConditions assessment={assessment} reading="positive" />);
    expect(markup).not.toContain("推定:");
  });

  it("uses only declared provenance in production without emitting inferred values", () => {
    // The pin is on the BAND's provenance contract specifically (the
    // verification realm has its own unrelated provenance vocabulary):
    // no production file passes the conditions band an "inferred" value, so
    // a future inference feature cannot ship without threading the marker.
    const offenders: string[] = [];
    const pattern = /provenance\s*[:=]\s*["'{]*\s*["']inferred["']/;
    for (const { path, source } of PRODUCTION_SOURCES) {
      if (pattern.test(source)) offenders.push(path);
    }
    expect(offenders).toEqual([]);
  });
});
