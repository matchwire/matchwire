// React's CSSProperties is deliberately closed (no index signature, csstype).
// The design-token guard permanently allows exactly one
// inline-style form — CSS custom-property bridges (style={{ "--x": value }},
// consumed by app.css via var()) — so type that form once, here.
import "react";

declare module "react" {
  interface CSSProperties {
    [customProperty: `--${string}`]: string | number | undefined;
  }
}
