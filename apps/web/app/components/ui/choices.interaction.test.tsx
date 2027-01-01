// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { BriefRevisionPanel } from "../brief-revision-panel";
import { DraftValueChoiceFieldset, ConflictChoiceFieldset } from "../import-draft-parts";
import { MaterialSourcePicker } from "../material-source-picker";
import { DelegationLedger } from "../settings/delegation-ledger";
import { Checkbox } from "./checkbox";
import { ComboboxInput } from "./combobox-input";
import { Select } from "./select";
import { Switch } from "./switch";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

it("holds scripted choices through attachment and keeps the native form usable", () => {
  const container = document.createElement("div");
  const change = vi.fn();
  const choices = () =>
    Array.from(
      container.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
        "[data-choice]",
      ),
    );
  const disabled = () => choices().map((control) => control.disabled);
  const committed: boolean[][] = [];
  function Snapshot() {
    useLayoutEffect(() => {
      committed.push(disabled());
    }, []);
    return null;
  }
  function Form({ locked }: { locked: boolean }) {
    return (
      <form>
        <Checkbox checked={false} data-choice disabled={locked} onChange={change}>
          Tick
        </Checkbox>
        <Checkbox
          checked={false}
          data-choice
          disabled={locked}
          onChange={change}
          aria-label="Row"
        />
        <Select value="a" data-choice disabled={locked} onChange={change}>
          <option>a</option>
        </Select>
        <ComboboxInput
          value=""
          controls="options"
          expanded={false}
          data-choice
          disabled={locked}
          onChange={change}
        />
        <Switch checked={false} data-choice disabled={locked} onClick={change} />
        <Checkbox name="terms" checked onChange={change} />
        <Checkbox name="tag" value="t" defaultChecked />
        <Select name="kind" value="a" onChange={change}>
          <option>a</option>
        </Select>
        <Switch name="contact" checked onCheckedChange={change} />
        <Snapshot />
      </form>
    );
  }
  const open = <Form locked={false} />;
  container.innerHTML = renderToString(open);
  const off = [true, true, true, true, true];
  const on = [false, false, false, false, false];
  const tick = container.querySelector("input");
  expect(disabled()).toEqual(off);
  tick?.closest("label")?.click();
  expect(tick?.checked).toBe(false);
  expect(Object.fromEntries(new FormData(container.querySelector("form") ?? undefined))).toEqual({
    terms: "on",
    tag: "t",
    kind: "a",
    contact: "on",
  });
  let root: Root;
  act(() => {
    root = hydrateRoot(container, open);
  });
  expect(committed).toEqual([off]);
  expect(disabled()).toEqual(on);
  expect(change).not.toHaveBeenCalled();
  act(() => tick?.closest("label")?.click());
  expect(change).toHaveBeenCalledTimes(1);
  act(() => root.render(<Form locked />));
  expect(disabled()).toEqual(off);
  act(() => root.render(<Form key="later" locked={false} />));
  expect(committed).toEqual([off, on]);
  act(() => root.unmount());
});

it("keeps draft, material and delegation choices still while their handlers load", () => {
  const options = [{ value: "draft", sourceLabel: "Form" }];
  const stub = () => {};
  function Review() {
    return (
      <>
        <DraftValueChoiceFieldset
          name="value"
          legend="Value"
          options={options}
          side={0}
          onChange={stub}
        />
        <ConflictChoiceFieldset
          name="conflict"
          legend="Conflict"
          currentValue="Current"
          options={options}
          side="current"
          onChange={stub}
        />
        <DelegationLedger ledger={{ dormant: true, enabled: true }} action="/api/settings-ai" />
        <MaterialSourcePicker
          shelf={[{ id: "a", label: "Example" }]}
          radioName="source"
          sourceId={null}
          file={null}
          onPickSource={stub}
          onPickFile={stub}
          testIdPrefix="test"
        />
        <BriefRevisionPanel
          revision={{
            generationLocale: "en",
            proposalId: "proposal",
            briefMoved: false,
            impact: { total: 0, positive: 0, even: 0, weak: 0 },
            items: [
              {
                id: "first",
                kind: "meet_add",
                currentText: null,
                proposedText: "Example",
                rationale: "Example",
                evidence: { declineCount: 0, evaluationCount: 0, missingCount: 0, entries: [] },
              },
            ],
          }}
        />
      </>
    );
  }
  const Stub = createRoutesStub([{ path: "/", Component: Review }]);
  const review = (
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub />
    </I18nextProvider>
  );
  const container = document.createElement("div");
  container.innerHTML = renderToString(review);
  const choices = () =>
    container.querySelectorAll('input[type="radio"]:disabled, input[type="checkbox"]:disabled');
  const toggle = () =>
    container.querySelector<HTMLButtonElement>('[data-testid="ledger-toggle-slots"]');
  expect(toggle()?.disabled).toBe(true);
  expect(choices()).toHaveLength(5);
  let root: Root;
  act(() => {
    root = hydrateRoot(container, review);
  });
  expect(toggle()?.disabled).toBe(false);
  expect(choices()).toHaveLength(0);
  expect(
    container.querySelectorAll('input[type="radio"]:enabled, input[type="checkbox"]:enabled'),
  ).toHaveLength(5);
  act(() => root.unmount());
});
