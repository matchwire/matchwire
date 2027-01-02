// @vitest-environment jsdom
import { act } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SlotFitNote, useProposalFields, useSlotFitNote } from "./slot-proposal-overlap";
import { Input } from "./ui/input";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const load = vi.fn();
const replies = new Map<string, { fit: "outside" } | { readFailed: true }>();
vi.mock("react-router", async (original) => ({
  ...(await original<typeof import("react-router")>()),
  useFetcher: ({ key }: { key: string }) => ({ state: "idle", load, data: replies.get(key) }),
}));

it("checks early times with and without an end without proposing either", () => {
  load.mockClear();
  const submit = vi.fn();
  function Proposal({ record }: { record: { threadId: string } | { candidacyId: string } }) {
    const { fields, dateRef, startRef, endRef, pickOverlap } = useProposalFields();
    useSlotFitNote({ record, fields, timeZone: "UTC", locale: "en", separator: "-" });
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Input name="date" type="date" ref={dateRef} />
        <Input name="start" type="time" ref={startRef} />
        <Input name="end" type="time" ref={endRef} />
        <output>{JSON.stringify(fields)}</output>
        <button
          type="button"
          onClick={() => pickOverlap({ ...fields, start: "11:00", end: "12:00" })}
        >
          Pick
        </button>
        <button type="submit">Propose</button>
      </form>
    );
  }
  const pair = (
    <>
      <Proposal record={{ threadId: "a" }} />
      <Proposal record={{ candidacyId: "b" }} />
    </>
  );
  const container = document.createElement("div");
  container.innerHTML = renderToString(pair);
  const forms = Array.from(container.querySelectorAll("form"));
  const checkFields = () => {
    for (const form of forms) {
      expect(form.querySelector("output")?.textContent).toBe(
        JSON.stringify(Object.fromEntries(new FormData(form))),
      );
    }
  };
  const values = ["2001-01-02", "09:00", "10:00", "2001-01-03", "09:00", ""];
  for (const [index, field] of container.querySelectorAll("input").entries())
    field.value = values[index] ?? "";
  let root: Root | undefined;
  vi.useFakeTimers();
  try {
    act(() => {
      root = hydrateRoot(container, pair);
    });
    checkFields();
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(load.mock.calls).toEqual([
      [
        "/org/slot-fit?threadId=a&startsAt=2001-01-02T09%3A00%3A00.000Z&endsAt=2001-01-02T10%3A00%3A00.000Z",
      ],
      ["/org/slot-fit?candidacyId=b&startsAt=2001-01-03T09%3A00%3A00.000Z"],
    ]);
    act(() => forms[1]?.querySelector("button")?.click());
    checkFields();
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(load).toHaveBeenLastCalledWith(
      "/org/slot-fit?candidacyId=b&startsAt=2001-01-03T11%3A00%3A00.000Z&endsAt=2001-01-03T12%3A00%3A00.000Z",
    );
    expect(submit).not.toHaveBeenCalled();
    act(() => forms[1]?.requestSubmit());
    expect(submit).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root?.unmount());
    vi.useRealTimers();
  }
});

function checkEdits(
  walk: (show: (date: string, start: string, end: string) => void, container: HTMLElement) => void,
) {
  const container = document.createElement("div");
  const root = createRoot(container);
  function Proposal({ date, start, end }: { date: string; start: string; end: string }) {
    const face = useSlotFitNote({
      record: { threadId: "test" },
      fields: { date, start, end },
      timeZone: "UTC",
      locale: "en",
      separator: "-",
    });
    return (
      <SlotFitNote face={face} outside={() => "outside"} unchecked="unchecked" testId="note" />
    );
  }
  const show = (date: string, start: string, end: string) => {
    act(() => root.render(<Proposal date={date} start={start} end={end} />));
    act(() => {
      vi.runOnlyPendingTimers();
    });
  };
  load.mockClear();
  vi.useFakeTimers();
  try {
    walk(show, container);
  } finally {
    replies.clear();
    act(() => root.unmount());
    vi.useRealTimers();
  }
}

it("checks a start without an end, but not a missing start or date", () => {
  checkEdits((show, container) => {
    show("2001-01-02", "09:00", "10:00");
    show("2001-01-02", "09:00", "");
    const startOnly = "/org/slot-fit?threadId=test&startsAt=2001-01-02T09%3A00%3A00.000Z";
    replies.set(startOnly, { fit: "outside" });
    show("2001-01-02", "09:00", "");
    expect(container.querySelector("p")?.textContent).toBe("outside");
    show("2001-01-02", "", "");
    expect(container.textContent).toBe("");
    show("", "09:00", "");
    expect(load.mock.calls).toEqual([
      [
        "/org/slot-fit?threadId=test&startsAt=2001-01-02T09%3A00%3A00.000Z&endsAt=2001-01-02T10%3A00%3A00.000Z",
      ],
      [startOnly],
    ]);
  });
});

it("keeps a failed check visible without announcing it again between two starts with no end", () => {
  checkEdits((show, container) => {
    const start = (time: string) => show("2001-01-02", time, "");
    start("09:00");
    replies.set("/org/slot-fit?threadId=test&startsAt=2001-01-02T09%3A00%3A00.000Z", {
      readFailed: true,
    });
    start("09:00");
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe("unchecked");
    const observer = new MutationObserver(() => {});
    observer.observe(container, { childList: true, characterData: true, subtree: true });
    try {
      start("09:15");
      expect(container.querySelector("p")?.textContent).toBe("unchecked");
      const key = "/org/slot-fit?threadId=test&startsAt=2001-01-02T09%3A15%3A00.000Z";
      expect(load).toHaveBeenLastCalledWith(key);
      replies.set(key, { readFailed: true });
      start("09:15");
      expect(status?.textContent).toBe("unchecked");
      expect(observer.takeRecords()).toEqual([]);
      replies.set(key, { fit: "outside" });
      start("09:15");
      expect(status?.textContent).toBe("outside");
    } finally {
      observer.disconnect();
    }
  });
});
