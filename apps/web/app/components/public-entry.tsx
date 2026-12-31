import {
  type PublicEntryEvent,
  publicEntryPoint,
  type PublicJobReturnEvent,
  publicJobReturnPoint,
} from "@matchwire/edition";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { DEFAULT_LOCALE, isSupportedLocale } from "../i18n/config";
import { FragmentPoint, hasWebFragment } from "./fragment-point";

type View = Extract<PublicEntryEvent, { event: "page_view" }>;
type Page = "landing" | "public-jobs" | Extract<View, { page: "public-job" }>["status"];

function view(page: Page, language: string): View {
  const common = {
    event: "page_view",
    surface: "app",
    language: isSupportedLocale(language) ? language : DEFAULT_LOCALE,
  } as const;
  if (page === "landing") return { ...common, page, audience: "common" };
  if (page === "public-jobs") return { ...common, page, audience: "job" };
  return { ...common, page: "public-job", audience: "job", status: page };
}

// Each route instance owns its listeners. The fragment subscribes in its mount
// effect, before the enclosing page's effect observes the committed location.
export function entryChannel<T>() {
  type Receive = (event: T) => void;
  const listeners = new Set<Receive>();
  function subscribe(receive: Receive) {
    listeners.add(receive);
    return () => {
      listeners.delete(receive);
    };
  }
  function notify(event: T) {
    for (const receive of listeners) {
      try {
        void Promise.resolve(receive(event)).catch(() => {});
      } catch {
        // A failed observer must never interrupt the link or the page.
      }
    }
  }
  return { subscribe, notify, active: () => listeners.size > 0 };
}

function Observer({
  page,
  events,
}: {
  page: Page;
  events: ReturnType<typeof entryChannel<PublicEntryEvent>>;
}) {
  const { key } = useLocation();
  const { i18n } = useTranslation("common");
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (!events.active()) return;
    const show = () => {
      previous.current = key;
      events.notify(view(page, i18n.language));
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) show();
    };
    // StrictMode can replay the effect. Only compare consecutive locations:
    // going back to a previous history entry must count again.
    if (previous.current !== key) {
      if ("prerendering" in document && document.prerendering) {
        document.addEventListener("prerenderingchange", show, { once: true });
      } else {
        show();
      }
    }
    window.addEventListener("pageshow", restored);
    return () => {
      document.removeEventListener("prerenderingchange", show);
      window.removeEventListener("pageshow", restored);
    };
  }, [key, page, events, i18n]);
  return <FragmentPoint point={publicEntryPoint} subscribe={events.subscribe} />;
}

const landing = { event: "cta_click", page: "landing", placement: "landing" } as const;
const job = { event: "cta_click", page: "public-job", audience: "job" } as const;
const choices = {
  candidateLogin: { ...landing, audience: "candidate", purpose: "login" },
  candidateSignup: { ...landing, audience: "candidate", purpose: "candidateSignup" },
  employerLogin: { ...landing, audience: "employer", purpose: "login" },
  about: { ...landing, audience: "common", purpose: "about" },
  open: { ...job, page: "public-jobs", purpose: "open", placement: "list" },
  browse: { ...job, purpose: "browse", placement: "status" },
  consider: { ...job, purpose: "consider", placement: "rail" },
  considerMobile: { ...job, purpose: "consider", placement: "mobile" },
  existing: { ...job, purpose: "login", placement: "rail" },
} as const;

export function usePublicEntry(page: Page, jobId?: string) {
  const [events] = useState(() =>
    hasWebFragment(publicEntryPoint) ? entryChannel<PublicEntryEvent>() : null,
  );
  const [returns] = useState(() =>
    page === "public" && hasWebFragment(publicJobReturnPoint)
      ? entryChannel<PublicJobReturnEvent>()
      : null,
  );
  function link(choice: Extract<PublicEntryEvent, { event: "cta_click" }>) {
    if (!events && !returns) return {};
    function activate() {
      events?.notify({ ...choice });
      if (
        jobId &&
        choice.page === "public-job" &&
        (choice.purpose === "login" || choice.purpose === "consider")
      ) {
        returns?.notify({ event: "selected", jobId });
      }
    }
    return {
      onClick(event: MouseEvent) {
        if (event.button === 0) activate();
      },
      onAuxClick(event: MouseEvent) {
        if (event.button === 1) activate();
      },
    };
  }
  return {
    fragment: (events || returns) && (
      <>
        {events && <Observer page={page} events={events} />}
        {returns && <FragmentPoint point={publicJobReturnPoint} subscribe={returns.subscribe} />}
      </>
    ),
    link: (name: keyof typeof choices) => link(choices[name]),
    header: (purpose: "home" | "login") =>
      link({
        event: "cta_click",
        page: page === "public-jobs" ? "public-jobs" : "public-job",
        audience: "job",
        purpose,
        placement: "header",
      }),
  };
}
