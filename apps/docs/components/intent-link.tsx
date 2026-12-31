"use client";

import NextLink from "next/link";
import { type ComponentProps, useState } from "react";

// Every internal link of the site. A link that merely scrolled into view
// fetches nothing; the first hover, keyboard focus or touch hands it back to
// the router's default prefetch, so the payload is on its way before the press.
export function IntentLink({
  href = "#",
  prefetch,
  onMouseEnter,
  onFocus,
  onTouchStart,
  ...props
}: ComponentProps<"a"> & { prefetch?: boolean }) {
  const [intent, setIntent] = useState(false);
  return (
    <NextLink
      {...props}
      href={href}
      prefetch={intent ? (prefetch ?? null) : false}
      onMouseEnter={(event) => {
        setIntent(true);
        onMouseEnter?.(event);
      }}
      onFocus={(event) => {
        setIntent(true);
        onFocus?.(event);
      }}
      onTouchStart={(event) => {
        setIntent(true);
        onTouchStart?.(event);
      }}
    />
  );
}
