import { describe, expect, it } from "vitest";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import {
  BulkActionBar,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from "./table";
import { renderJa } from "./i18n.test-helper";

/**
 * Table＋BulkActionBar does not render the bar at 0
 * selected and shows the count above 0; the selection column reuses
 * Checkbox; a selected row carries the wire-tint face (§3).
 */
describe("Table", () => {
  it("composes the table skin with a selection column", () => {
    const markup = renderJa(
      <Table>
        <TableHead>
          <TableRow>
            <TableHeaderCell>
              <Checkbox aria-label="Select all" />
            </TableHeaderCell>
            <TableHeaderCell>Candidate</TableHeaderCell>
          </TableRow>
        </TableHead>
        <TableBody>
          <TableRow selected>
            <TableCell>
              <Checkbox aria-label="Select" checked readOnly />
            </TableCell>
            <TableCell>Anonymous candidate A</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    expect(markup).toContain("<table");
    expect(markup).toContain("<thead");
    expect(markup).toContain('type="checkbox"');
    expect(markup).toContain('aria-label="Select all"');
    expect(markup).toContain('data-selected="true"');
    expect(markup).toContain("bg-wire-tint");
    expect(markup).toContain("text-fg-muted text-meta");
    // The default keeps the horizontal-scroll receptacle.
    expect(markup).toContain("overflow-x-auto");
  });

  it("overflowX={false} drops the scroll wrapper — the page owns the scroll (v7)", () => {
    const markup = renderJa(
      <Table overflowX={false}>
        <TableBody>
          <TableRow>
            <TableCell>Row</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    expect(markup).toContain("<table");
    expect(markup).not.toContain("overflow-x-auto");
  });
});

describe("BulkActionBar", () => {
  it("renders nothing at zero selection", () => {
    expect(
      renderJa(
        <BulkActionBar count={0}>
          <Button size="sm">Add to pool</Button>
        </BulkActionBar>,
      ),
    ).toBe("");
  });

  it("renders the count, actions and clear control above zero", () => {
    const markup = renderJa(
      <BulkActionBar count={3} onClear={() => undefined}>
        <Button size="sm">Add to pool</Button>
      </BulkActionBar>,
    );
    expect(markup).toContain("3件を選択中");
    expect(markup).toContain("Add to pool");
    expect(markup).toContain("選択を解除");
  });
});
