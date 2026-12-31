import {
  LOCKUP_VIEW_BOX,
  SYMBOL_PADS,
  SYMBOL_PATH_D,
  SYMBOL_STROKE_WIDTH,
  SYMBOL_VIEW_BOX,
  WORDMARK_PATHS,
} from "../brand-geometry.generated";
import { cn } from "../ui/cn";

/**
 * The wire symbol's track and pads, shared by the lockup and the standalone
 * symbol: one drawing of the generated geometry, so the two cannot drift.
 */
function SymbolTrack() {
  return (
    <>
      <path
        d={SYMBOL_PATH_D}
        fill="none"
        stroke="currentColor"
        strokeWidth={SYMBOL_STROKE_WIDTH}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {SYMBOL_PADS.map((pad) => (
        <circle key={`${pad.cx},${pad.cy}`} cx={pad.cx} cy={pad.cy} r={pad.r} fill="currentColor" />
      ))}
    </>
  );
}

/**
 * Inline-SVG brand symbol alone (the display cut, 24px and up —
 * `docs/brand/README.md` usage rules). Same generated geometry as the lockup's
 * symbol; the caller sizes it (`size-6` is the display-cut floor).
 */
export function BrandSymbol({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={SYMBOL_VIEW_BOX}
      role="img"
      aria-label="matchwire"
      className={cn("block size-6 text-wire", className)}
    >
      <SymbolTrack />
    </svg>
  );
}

/**
 * Inline-SVG brand lockup. Geometry comes from the generated single source
 * (`pnpm brand`); the wire symbol uses the `wire` color and the
 * wordmark inherits `currentColor` from its parent. Usage rules remain
 * canonical in `docs/brand/README.md`.
 */
export function BrandLockup({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={LOCKUP_VIEW_BOX}
      role="img"
      aria-label="matchwire"
      className={cn("block h-5.5 w-auto", className)}
    >
      <g className="text-wire" color="currentColor">
        <SymbolTrack />
      </g>
      {WORDMARK_PATHS.map((d) => (
        <path key={d} fill="currentColor" d={d} />
      ))}
    </svg>
  );
}
