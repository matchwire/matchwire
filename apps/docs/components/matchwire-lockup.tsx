// The matchwire lockup (symbol + outlined wordmark). Geometry is imported from
// the generated single source (`pnpm brand`) — currentColor
// throughout, so it follows the surrounding text color in both Fumadocs
// themes. Do not retypeset the wordmark; revise the masters in docs/brand/ and
// regenerate if the brand changes.
import {
  LOCKUP_VIEW_BOX,
  SYMBOL_PADS,
  SYMBOL_PATH_D,
  SYMBOL_STROKE_WIDTH,
  WORDMARK_PATHS,
} from "./brand-geometry.generated";

export function MatchwireLockup({ height = 22 }: { height?: number }) {
  return (
    <svg viewBox={LOCKUP_VIEW_BOX} height={height} role="img" aria-label="matchwire">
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
      {WORDMARK_PATHS.map((d) => (
        <path key={d} fill="currentColor" d={d} />
      ))}
    </svg>
  );
}
