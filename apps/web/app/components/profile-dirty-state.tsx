import { useOnboardingEdits } from "./onboarding-steps";
import {
  createContext,
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { type BlockerFunction, useBlocker } from "react-router";
import { isOverlayOnlyMove } from "../lib/overlay-revalidate";
import { Chip } from "./ui/chip";

type SaveState = "saved" | "dirty" | "saving" | "failed";

interface ProfileDirtyContextValue {
  markDirty: (scope: string) => void;
  markSaving: (scope: string) => number;
  markSaved: (scope: string, submittedRevision?: number) => void;
  markFailed: (scope: string, submittedRevision: number) => void;
  confirmDiscard: (scope: string) => boolean;
  /**
   * The scope's state read synchronously from the registry, for handlers
   * that must not subscribe: the status channel moves on every keystroke, so
   * a form owner subscribed to it would re-render on each one, and a handler
   * running in the same tick as a mark would read the last render's state.
   */
  peek: (scope: string) => SaveState;
}

type ScopeState = { state: SaveState; revision: number };

const ProfileDirtyContext = createContext<ProfileDirtyContextValue | null>(null);
const ProfileScopeStatesContext = createContext<Record<string, ScopeState>>({});

export function useProfileDirtyState(): ProfileDirtyContextValue | null {
  return useContext(ProfileDirtyContext);
}

/** Read-only status channel kept separate so typing does not rerender form-action consumers. */
export function useProfileScopeState(scope: string): SaveState {
  return useContext(ProfileScopeStatesContext)[scope]?.state ?? "saved";
}

/**
 * One scope's send bookkeeping for a form on an in-page save rail (the
 * employer faces): `sent()` at an accepted dispatch marks the scope
 * saving — a clean scope stays clean, pressing save on nothing is not an
 * edit — and `settled(ok)` closes it on ok or marks it failed on a refusal.
 * `keepTyped` compares the revision so text typed during the flight stays
 * unsaved (the tell form keeps its fields); the default closes the scope
 * regardless, for editors that remount, close or clear on ok.
 */
export function useScopeSend(
  scope: string,
  keepTyped = false,
): { sent: () => void; settled: (ok: boolean) => void } {
  // The functions channel only — never the status channel (see `peek`).
  const dirtyState = useProfileDirtyState();
  const revision = useRef<number | null>(null);
  return useMemo(
    () => ({
      sent: () => {
        revision.current =
          dirtyState === null
            ? null
            : dirtyState.peek(scope) === "saved"
              ? 0
              : dirtyState.markSaving(scope);
      },
      settled: (ok) => {
        const submitted = revision.current;
        revision.current = null;
        if (dirtyState === null || submitted === null) return;
        if (ok) dirtyState.markSaved(scope, keepTyped ? submitted : undefined);
        else dirtyState.markFailed(scope, submitted);
      },
    }),
    [dirtyState, scope, keepTyped],
  );
}

/** Aggregate several editor scopes through one context subscription. */
export function useProfileScopesEditing(scopes: readonly string[]): boolean {
  const states = useContext(ProfileScopeStatesContext);
  return scopes.some((scope) => (states[scope]?.state ?? "saved") !== "saved");
}

/**
 * The tier 1 Editing mark alone, for a head that carries no draft/confirmed
 * status of its own (the job head, a defaults category). Nothing
 * renders while every scope is saved.
 */
export function EditingChip({ scopes, testId }: { scopes: readonly string[]; testId: string }) {
  const { t } = useTranslation("profile");
  const editing = useProfileScopesEditing(scopes);
  if (!editing) return null;
  return (
    <Chip tier={1} data-testid={testId}>
      {t("editor.status.editing")}
    </Chip>
  );
}

function hasUnsaved(scopes: Record<string, ScopeState>): boolean {
  return Object.values(scopes).some((entry) => entry.state !== "saved");
}

/**
 * The router's location as the URL the overlay judgement reads; the origin is
 * never compared. The hash is left out on purpose: with it, a hash-only move
 * would read as an overlay move and pass without a question.
 */
function locationUrl(location: { pathname: string; search: string }): URL {
  return new URL(`${location.pathname}${location.search}`, "http://localhost");
}

/**
 * One page-wide registry for section-local editors and their navigation
 * guard — the candidate's profile editor and the employer's edit faces
 * (brief, tell, company tell, company) share it. The router guard
 * reads the registry's synchronous ref, not a render-captured boolean: a
 * `navigate()` fired in the same tick as `markSaved` (the brief's publish,
 * which saves and then lands in the room) passes without a question.
 */
export function ProfileDirtyBoundary({ children }: { children: ReactNode }) {
  const { t } = useTranslation("profile");
  const [scopes, setScopes] = useState<Record<string, ScopeState>>({});
  const scopesRef = useRef<Record<string, ScopeState>>({});
  const dirty = hasUnsaved(scopes);
  useOnboardingEdits(useCallback(() => hasUnsaved(scopesRef.current), []));
  // A stable function: react-router re-registers the blocker whenever the
  // function's identity moves, and this boundary re-renders on every mark.
  // A move that changes only what is laid over the page — the settings modal
  // opening, switching tabs, closing — leaves the page and what was typed
  // where they are, so it is not a leave and asks nothing (D-338).
  const shouldBlock = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) =>
      hasUnsaved(scopesRef.current) &&
      !isOverlayOnlyMove(locationUrl(currentLocation), locationUrl(nextLocation)),
    [],
  );
  const blocker = useBlocker(shouldBlock);

  useEffect(() => {
    if (blocker.state !== "blocked") return;
    if (window.confirm(t("editor.saveState.leaveConfirm"))) blocker.proceed();
    else blocker.reset();
  }, [blocker, t]);

  useEffect(() => {
    if (!dirty) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);

  const value = useMemo<ProfileDirtyContextValue>(
    () => ({
      markDirty: (scope) => {
        const previous = scopesRef.current[scope];
        scopesRef.current = {
          ...scopesRef.current,
          [scope]: { state: "dirty", revision: (previous?.revision ?? 0) + 1 },
        };
        setScopes(scopesRef.current);
      },
      markSaving: (scope) => {
        const revision = scopesRef.current[scope]?.revision ?? 0;
        scopesRef.current = {
          ...scopesRef.current,
          [scope]: { state: "saving", revision },
        };
        setScopes(scopesRef.current);
        return revision;
      },
      markSaved: (scope, submittedRevision) => {
        const currentScope = scopesRef.current[scope];
        if (
          currentScope === undefined ||
          (submittedRevision !== undefined && currentScope.revision !== submittedRevision)
        ) {
          return;
        }
        const { [scope]: _removed, ...remaining } = scopesRef.current;
        scopesRef.current = remaining;
        setScopes(remaining);
      },
      markFailed: (scope, submittedRevision) => {
        const currentScope = scopesRef.current[scope];
        if (currentScope === undefined || currentScope.revision !== submittedRevision) return;
        scopesRef.current = {
          ...scopesRef.current,
          [scope]: { ...currentScope, state: "failed" },
        };
        setScopes(scopesRef.current);
      },
      peek: (scope) => scopesRef.current[scope]?.state ?? "saved",
      confirmDiscard: (scope) => {
        const currentScope = scopesRef.current[scope];
        if (
          currentScope !== undefined &&
          currentScope.state !== "saved" &&
          !window.confirm(t("editor.saveState.leaveConfirm"))
        ) {
          return false;
        }
        if (currentScope !== undefined) {
          const { [scope]: _removed, ...remaining } = scopesRef.current;
          scopesRef.current = remaining;
          setScopes(remaining);
        }
        return true;
      },
    }),
    [t],
  );
  const markDirty = useCallback(
    (event: FormEvent<HTMLDivElement>) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const owner = target.closest<HTMLElement>("[data-profile-dirty-scope]");
      const scope = owner?.dataset.profileDirtyScope;
      if (scope !== undefined && scope !== "") value.markDirty(scope);
    },
    [value],
  );

  return (
    <ProfileDirtyContext.Provider value={value}>
      <ProfileScopeStatesContext.Provider value={scopes}>
        {/* Bubble phase: the mark and the field's onChange run in the same
            React dispatch of the native input event, so they render together.
            A capture-phase mark ran in an earlier, separate dispatch, and a
            render committed between the two (a save settling in the same
            moment) could write the field's old value back before onChange
            read it. */}
        <div onInput={markDirty}>{children}</div>
      </ProfileScopeStatesContext.Provider>
    </ProfileDirtyContext.Provider>
  );
}
