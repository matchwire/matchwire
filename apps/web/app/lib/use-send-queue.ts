import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** The two facts of a fetcher the queue reads. */
interface FetcherFace<Data> {
  state: "idle" | "loading" | "submitting";
  data: Data | undefined;
}

/**
 * The presses of a hand that shows its result at the press — a row that
 * hides, a field that empties — each one write through one fetcher. A press
 * made while an answer is awaited is not dropped: it waits its turn and goes
 * out once the fetcher is free again, in the order the presses came, so the
 * hand keeps its pressable face (design README §8). Each answer is read once,
 * with the press it belongs to and the presses still waiting; the reader says
 * whether those go out (`"next"`) or are dropped (`"drop"`, a refusal that
 * puts the rows back sends nothing after it).
 *
 * `waiting` is the press out and the ones behind it, in order. A queue left
 * when the hand leaves the page is not sent. Every answer must be a fresh
 * object (a cut-off send's `TransportFailed` is one per send): an answer that
 * is `undefined` or the previous object is never read, and the queue would
 * wait on it.
 */
export function useSendQueue<Item, Data>(
  fetcher: FetcherFace<Data>,
  send: (item: Item) => void,
  read: (item: Item, answer: Data, behind: readonly Item[]) => "next" | "drop",
): { press: (item: Item) => void; waiting: readonly Item[] } {
  const [waiting, setWaiting] = useState<readonly Item[]>([]);
  // Held synchronously: the fetcher's state is still idle in the render after
  // a submit, and a press in that window must wait too. The head is out.
  const queue = useRef<readonly Item[]>([]);
  const out = useRef(false);
  const consumed = useRef<Data | undefined>(undefined);
  const latest = useRef({ send, read });
  useLayoutEffect(() => {
    latest.current = { send, read };
  });

  useEffect(() => {
    const answer = fetcher.data;
    if (!out.current || fetcher.state !== "idle" || answer === undefined) return;
    if (answer === consumed.current) return;
    consumed.current = answer;
    out.current = false;
    const [item, ...behind] = queue.current;
    if (item === undefined) return;
    queue.current = latest.current.read(item, answer, behind) === "next" ? behind : [];
    const next = queue.current[0];
    if (next !== undefined) {
      out.current = true;
      latest.current.send(next);
    }
    setWaiting(queue.current);
  }, [fetcher.state, fetcher.data]);

  return {
    press: (item) => {
      queue.current = [...queue.current, item];
      setWaiting(queue.current);
      if (out.current) return;
      out.current = true;
      latest.current.send(item);
    },
    waiting,
  };
}
