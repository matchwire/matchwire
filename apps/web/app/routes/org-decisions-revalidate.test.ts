import type { ShouldRevalidateFunctionArgs } from "react-router";
import { describe, expect, it } from "vitest";
import { shouldRevalidate as detailShouldRevalidate } from "./decision-detail";

const url = (value: string) => new URL(value, "https://app.example");
const REF = "0b1c2d3e-0000-4000-8000-000000000001";

function args(current: string, next: string): ShouldRevalidateFunctionArgs {
  return {
    currentUrl: url(current),
    nextUrl: url(next),
    defaultShouldRevalidate: true,
  } as ShouldRevalidateFunctionArgs;
}

describe("shouldRevalidate on /org/decisions", () => {
  it("skips settings-only and panel moves but reloads details for another decision", () => {
    const detail = `/org/decisions/advance/${REF}`;
    expect(detailShouldRevalidate(args(detail, `${detail}?settings=account`))).toBe(false);
    expect(detailShouldRevalidate(args(detail, `${detail}?panel=advance:${REF}`))).toBe(false);
    expect(detailShouldRevalidate(args(detail, "/org/decisions/schedule/other"))).toBe(true);
  });
});
