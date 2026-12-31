import type { CandidateProfile, SocialProfile } from "@matchwire/schema";
import { linkUrlToSocialProfile, normalizeLinkUrl, parseLinkUrl } from "@matchwire/schema";
import { type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { prune } from "../lib/prune";
import { usePressedHand } from "../lib/use-in-page-save";
import {
  LINK_HOST_CLASSES,
  LINK_MAIN_CLASSES,
  LINK_ROW_CLASSES,
  LinkRowBody,
} from "./link-row-parts";
import { IntentFailureBanner, useProfileIntent } from "./profile-entry-form";
import { useProfileDirtyState } from "./profile-dirty-state";
import {
  SECTION_CLASSES,
  SECTION_HEAD_CLASSES,
  SECTION_TITLE_CLASSES,
  SectionStatusChip,
} from "./profile-entry-section";
import { isImeCommitEnter } from "./search/ime-guard";
import { LIST_FRAME_PROPS, watchAnswerPressed } from "./ui/answer-leave-focus";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import { Input } from "./ui/input";
import { toast } from "./ui/toast";

/**
 * Links section. Known networks render a monogram and username;
 * generic URLs render a favicon and domain. `parseLinkUrl` owns the pure display
 * projection, while `basics.url` and `basics.profiles` retain the canonical
 * storage shape through `update-basics`. The row's look lives in
 * `link-row-parts.tsx`, which the company page reads too.
 */

/**
 * Rows without a URL render stored network and username as plain text without
 * attempting favicon or icon resolution.
 */
function LegacyRowBody({ profile }: { profile: SocialProfile }) {
  return (
    <>
      <span className={LINK_MAIN_CLASSES}>{profile.network}</span>
      {profile.username === undefined ? null : (
        <span className={LINK_HOST_CLASSES}>@{profile.username}</span>
      )}
    </>
  );
}

/** A row's value: its URL, or for a row without one its network and username. */
function linkRowValue(profile: SocialProfile): string {
  return profile.url === undefined
    ? `network:${profile.network}:${profile.username ?? ""}`
    : `url:${profile.url}`;
}

interface KeyedRows {
  values: readonly string[];
  keys: readonly string[];
}

const sameValues = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * Each row keeps its key from one render to the next, so a removed row's
 * elements leave the page and the next row's Delete is never handed the
 * focus the pressed one held. Rows are matched to the previous render's by
 * value, in order. Two rows can share a value (legacy rows without a URL), and
 * then the value alone cannot say which one went: the row this section removed
 * is dropped by its index first, so the one pressed is the one that leaves.
 * A new key is never one the previous render held.
 */
export function reconcileLinkRowKeys(
  previous: KeyedRows | null,
  values: readonly string[],
  removed: { from: readonly string[]; index: number } | null,
): string[] {
  let carried = previous;
  if (previous !== null && removed !== null && sameValues(removed.from, previous.values)) {
    const rest = (_: unknown, i: number) => i !== removed.index;
    const remaining = previous.values.filter(rest);
    if (sameValues(values, remaining)) {
      carried = { values: remaining, keys: previous.keys.filter(rest) };
    }
  }
  const free = new Map<string, string[]>();
  carried?.values.forEach((value, i) => {
    const key = carried.keys[i];
    if (key === undefined) return;
    free.set(value, [...(free.get(value) ?? []), key]);
  });
  const taken = new Set(previous?.keys ?? []);
  return values.map((value) => {
    const reused = free.get(value)?.shift();
    if (reused !== undefined) return reused;
    let n = 0;
    while (taken.has(`${value}#${n}`)) n += 1;
    const key = `${value}#${n}`;
    taken.add(key);
    return key;
  });
}

function useLinkRowKeys(profiles: readonly SocialProfile[]) {
  const values = profiles.map(linkRowValue);
  const previous = useRef<KeyedRows | null>(null);
  const removed = useRef<{ from: readonly string[]; index: number } | null>(null);
  const keys = reconcileLinkRowKeys(previous.current, values, removed.current);
  previous.current = { values, keys };
  return {
    keys,
    markRemoved: (index: number) => {
      removed.current = { from: values, index };
    },
  };
}

function LinkRow({
  children,
  onRemove,
  spinning,
  busy,
  removeLabel,
  testId,
  removeTestId,
}: {
  children: ReactNode;
  onRemove: () => void;
  /** This row's own removal is the send in flight. */
  spinning: boolean;
  busy: boolean;
  removeLabel: string;
  testId: string;
  removeTestId: string;
}) {
  return (
    <div className={LINK_ROW_CLASSES} data-testid={testId}>
      {children}
      <Button
        variant="outline"
        size="sm"
        className="ml-auto"
        busy={spinning}
        disabled={busy}
        onClick={() => {
          // The row leaves with its hand; focus then goes to the section.
          watchAnswerPressed();
          onRemove();
        }}
        data-testid={removeTestId}
      >
        {removeLabel}
      </Button>
    </div>
  );
}

/**
 * Links editor with entry-level confirmation and no card-level save.
 * An existing `basics.url` appears first and can be removed, while every new
 * link is appended to `profiles`. This section is the sole URL editing surface.
 */
export function LinksSection({
  basics,
  version,
}: {
  basics: CandidateProfile["basics"];
  version: number;
}) {
  const { t } = useTranslation("profile");
  const [draft, setDraft] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const lastCompositionEnd = useRef<number | null>(null);
  const submittedOperation = useRef<"add" | "remove" | null>(null);
  const dirtyState = useProfileDirtyState();
  const intent = useProfileIntent({
    scope: "links",
    onOk: () => {
      if (submittedOperation.current === "add") setDraft("");
      else if (draft !== "") dirtyState?.markDirty("links");
      submittedOperation.current = null;
      toast({ title: t("editor.toast.saved") });
    },
  });
  const profiles = basics.profiles ?? [];
  const { keys: rowKeys, markRemoved } = useLinkRowKeys(profiles);
  const hand = usePressedHand(intent.busy);

  const submitBasics = (
    next: CandidateProfile["basics"],
    operation: "add" | "remove",
    pressed: string,
  ) => {
    const accepted = intent.submit({
      _action: "update-basics",
      // Overlay link changes on the latest loader value so unrelated basics survive.
      basics: JSON.stringify(prune(next)),
      // What the section opened on: only the links it changed are
      // written onto the latest basics.
      base: JSON.stringify(basics),
      expectedVersion: String(version),
    });
    if (!accepted) return;
    submittedOperation.current = operation;
    hand.press(pressed);
  };

  const normalizedUrls = new Set(
    [basics.url, ...profiles.map((profile) => profile.url)]
      .filter((url): url is string => url !== undefined)
      .map(normalizeLinkUrl),
  );

  const onAdd = () => {
    // Block both keyboard and button submission in flight to avoid a stale version.
    if (intent.busy) return;
    const raw = draft.trim();
    if (raw === "") return;
    const profileRow = linkUrlToSocialProfile(raw);
    if (profileRow === null) {
      setInputError(t("editor.links.invalid"));
      return;
    }
    if (profileRow.url !== undefined && normalizedUrls.has(profileRow.url)) {
      setInputError(t("editor.links.duplicate"));
      return;
    }
    setInputError(null);
    submitBasics({ ...basics, profiles: [...profiles, profileRow] }, "add", "add");
  };

  return (
    <section
      {...LIST_FRAME_PROPS}
      aria-labelledby="section-links-heading"
      className={cn(SECTION_CLASSES, "outline-none")}
      id="section-links"
      data-testid="links"
      data-profile-dirty-scope="links"
    >
      <div className={SECTION_HEAD_CLASSES}>
        <h2 id="section-links-heading" className={SECTION_TITLE_CLASSES}>
          {t("editor.section.links")}
        </h2>
        <SectionStatusChip
          hasDraft={false}
          confirmed={basics.url !== undefined || profiles.length > 0}
          editingScopes={["links"]}
          testId="section-links"
        />
      </div>
      <IntentFailureBanner failure={intent.failure} testId="links" />
      {basics.url === undefined && profiles.length === 0 ? (
        <p className="m-0 text-fg-muted text-sub">{t("editor.links.empty")}</p>
      ) : null}
      {basics.url === undefined ? null : (
        <LinkRow
          onRemove={() => submitBasics({ ...basics, url: undefined }, "remove", "url")}
          spinning={hand.pressed === "url"}
          busy={intent.busy}
          removeLabel={t("common:action.delete")}
          testId="links-basics-url"
          removeTestId="links-basics-url-remove"
        >
          <LinkRowBody info={parseLinkUrl(basics.url)} rawUrl={basics.url} />
        </LinkRow>
      )}
      {profiles.map((profile, index) => (
        <LinkRow
          key={rowKeys[index]}
          onRemove={() => {
            markRemoved(index);
            submitBasics(
              { ...basics, profiles: profiles.filter((_, i) => i !== index) },
              "remove",
              `row:${rowKeys[index]}`,
            );
          }}
          spinning={hand.pressed === `row:${rowKeys[index]}`}
          busy={intent.busy}
          removeLabel={t("common:action.delete")}
          testId={`links-row-${index}`}
          removeTestId={`links-remove-${index}`}
        >
          {profile.url === undefined ? (
            <LegacyRowBody profile={profile} />
          ) : (
            <LinkRowBody info={parseLinkUrl(profile.url)} rawUrl={profile.url} />
          )}
        </LinkRow>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="url"
          inputMode="url"
          aria-label={t("editor.links.inputAria")}
          placeholder={t("editor.links.placeholder")}
          value={draft}
          readOnly={intent.busy}
          invalid={inputError !== null}
          onChange={(event) => {
            setDraft(event.target.value);
            setInputError(null);
          }}
          onCompositionEnd={() => {
            lastCompositionEnd.current = Date.now();
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.key !== "Enter") return;
            event.preventDefault();
            if (
              isImeCommitEnter(
                {
                  key: event.key,
                  isComposing: event.nativeEvent.isComposing,
                  keyCode: event.nativeEvent.keyCode,
                  at: Date.now(),
                },
                lastCompositionEnd.current,
              )
            ) {
              return;
            }
            onAdd();
          }}
          className="w-auto flex-1"
          data-testid="links-url-input"
        />
        <Button
          variant="solid"
          size="control"
          busy={hand.pressed === "add"}
          disabled={intent.busy}
          onClick={onAdd}
          data-testid="links-add"
        >
          {t("editor.links.add")}
        </Button>
      </div>
      {inputError === null ? null : (
        <p className="m-0 text-error-text text-sub" data-testid="links-input-error">
          {inputError}
        </p>
      )}
    </section>
  );
}
