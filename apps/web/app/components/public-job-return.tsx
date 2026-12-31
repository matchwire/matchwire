import { type PublicJobReturnEvent, publicJobReturnPoint } from "@matchwire/edition";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { FragmentPoint, hasWebFragment } from "./fragment-point";
import { entryChannel } from "./public-entry";

type Arrival = {
  jobId: string;
  face: "signin" | Extract<PublicJobReturnEvent, { event: "detail" }>["face"];
};

export function PublicJobArrival(props: Arrival) {
  return hasWebFragment(publicJobReturnPoint) ? <Observer {...props} /> : null;
}

function Observer({ jobId, face }: Arrival) {
  const [events] = useState(entryChannel<PublicJobReturnEvent>);
  const { key } = useLocation();
  const previous = useRef<string | null>(null);
  useEffect(() => {
    // A revalidation can change the face without a new arrival.
    if (!events.active() || previous.current === key) return;
    const show = () => {
      previous.current = key;
      events.notify(
        face === "signin" ? { event: "signin", jobId } : { event: "detail", jobId, face },
      );
    };
    if ("prerendering" in document && document.prerendering) {
      document.addEventListener("prerenderingchange", show, { once: true });
      return () => document.removeEventListener("prerenderingchange", show);
    }
    show();
  }, [events, key, jobId, face]);
  return <FragmentPoint point={publicJobReturnPoint} subscribe={events.subscribe} />;
}
