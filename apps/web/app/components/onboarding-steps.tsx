import { type OnboardingStepEvent, onboardingStepsPoint } from "@matchwire/edition";
import {
  type ContextType,
  createContext,
  type MouseEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { UNSAFE_DataRouterContext } from "react-router";
import { FragmentPoint, hasWebFragment } from "./fragment-point";

type Router = NonNullable<ContextType<typeof UNSAFE_DataRouterContext>>["router"];
type Exit = Extract<OnboardingStepEvent, { event: "onboarding_step_exit" }>;
type Step = OnboardingStepEvent["step"];
type Flow = OnboardingStepEvent["flow"];
type Receive = (event: OnboardingStepEvent) => void;

function view(flow: Flow, step: Step): OnboardingStepEvent | null {
  const event = "onboarding_step_view";
  if (step === "connect")
    return flow === "candidate" ? null : { event, realm: "staff", flow, step };
  if (step === "company") return flow === "admin" ? { event, realm: "staff", flow, step } : null;
  return flow === "candidate" ? { event, realm: "candidate", flow, step } : null;
}

// The shell outlives the two pages. Bind a press to the router's own location
// key without writing an identifier to history, the URL or any storage.
function channel(router: Router, flow: Flow) {
  const receivers = new Set<Receive>();
  const unsettled = new Set<() => boolean>();
  let pending: { key: string; exit: Exit } | null = null;
  let stop: (() => void) | undefined;
  function clear() {
    stop?.();
    stop = undefined;
    pending = null;
  }
  function subscribe(receive: Receive) {
    receivers.add(receive);
    return () => {
      receivers.delete(receive);
      if (!receivers.size) clear();
    };
  }
  function notify(event: OnboardingStepEvent) {
    for (const receive of receivers) {
      try {
        receive(event);
      } catch {
        /* An observer cannot stop navigation or another observer. */
      }
    }
  }
  function start(exit: Exit) {
    if (!receivers.size || exit.flow !== flow) return;
    clear();
    if (
      [...unsettled].some((check) => check()) ||
      [...router.state.fetchers.values()].some(
        (f) =>
          f.formMethod === "POST" && f.formAction?.split("?")[0] === router.state.location.pathname,
      )
    )
      exit = { ...exit, version: null };
    // Link starts the navigation in this dispatch. The discard prompt may
    // block it first. Proceeding creates a fresh key, resetting cancels it.
    const origin = router.state.location;
    let blocked = false;
    const watch = router.subscribe((state) => {
      if ([...state.blockers.values()].some((b) => b.state === "blocked")) {
        blocked = true;
        return;
      }
      const target = state.navigation.location ?? state.location;
      if (target === origin) {
        if (![...state.blockers.values()].some((b) => b.state === "proceeding")) clear();
        return;
      }
      if (state.errors || (pending && pending.key !== target.key)) return clear();
      pending = { key: target.key, exit };
    });
    stop = watch;
    queueMicrotask(() => {
      if (stop === watch && !blocked && !pending) clear();
    });
  }
  function show(step: Step) {
    const event = view(flow, step);
    const arrival = pending;
    clear();
    if (!event) return;
    if (
      arrival &&
      router.state.historyAction === "PUSH" &&
      router.state.location.key === arrival.key &&
      arrival.exit.arrival === step
    )
      notify(arrival.exit);
    notify(event);
  }
  return { subscribe, start, show, clear, unsettled };
}

const Steps = createContext<ReturnType<typeof channel> | null>(null);

export function OnboardingSteps({ flow, children }: { flow: Flow | null; children: ReactNode }) {
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const events = useMemo(
    () => (flow && router && hasWebFragment(onboardingStepsPoint) ? channel(router, flow) : null),
    [flow, router],
  );
  useEffect(() => {
    if (!events) return;
    window.addEventListener("pagehide", events.clear);
    return () => {
      window.removeEventListener("pagehide", events.clear);
      events.clear();
    };
  }, [events]);
  return (
    <Steps.Provider value={events}>
      {events && <FragmentPoint point={onboardingStepsPoint} subscribe={events.subscribe} />}
      {children}
    </Steps.Provider>
  );
}

// The editor can be a sibling of the footer. Read its synchronous state
// at the press, without subscribing the whole page to every keystroke.
export function useOnboardingEdits(check: () => boolean) {
  const events = useContext(Steps);
  useEffect(() => {
    if (!events) return;
    events.unsettled.add(check);
    return () => {
      events.unsettled.delete(check);
    };
  }, [events, check]);
}

// A refusal on a shared save rail can leave several fields unsaved.
// Keep field names only, local to the mounted editor.
export function useOnboardingRefusals() {
  const events = useContext(Steps);
  return useMemo(() => (events ? new Set<string>() : null), [events]);
}

export function useOnboardingStep(step: Step | null) {
  const events = useContext(Steps);
  const shown = useRef<typeof events>(null);
  useEffect(() => {
    if (!events || !step) return;
    const show = () => {
      shown.current = events;
      events.show(step);
    };
    const restored = (e: PageTransitionEvent) => {
      if (e.persisted) show();
    };
    if (shown.current !== events) {
      if ("prerendering" in document && document.prerendering)
        document.addEventListener("prerenderingchange", show, { once: true });
      else show();
    }
    window.addEventListener("pageshow", restored);
    return () => {
      document.removeEventListener("prerenderingchange", show);
      window.removeEventListener("pageshow", restored);
    };
  }, [events, step]);
}

export function useOnboardingLink(
  step: Exit["step"],
  action: Exit["action"],
  readVersion?: () => number | null,
) {
  const events = useContext(Steps);
  if (!events) return undefined;
  return (e: MouseEvent<HTMLAnchorElement>) => {
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      e.shiftKey ||
      (e.currentTarget.target && e.currentTarget.target !== "_self")
    )
      return;
    const version = readVersion?.() ?? null;
    const event = "onboarding_step_exit";
    if (step === "company")
      events.start({
        event,
        realm: "staff",
        flow: "admin",
        step,
        action: "next",
        arrival: "connect",
        version,
      });
    else {
      const candidate = { event, realm: "candidate", flow: "candidate", action, version } as const;
      events.start(
        step === "profile"
          ? { ...candidate, step, arrival: "conditions" }
          : { ...candidate, step, arrival: "ready" },
      );
    }
  };
}
