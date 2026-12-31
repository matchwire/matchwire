import { describe, expect, it } from "vitest";
import {
  INTEGRATION_HOOK_TIMEOUT_MS,
  INTEGRATION_TEST_TIMEOUT_MS,
  laneLoadFactor,
  stretchedLaneTimeouts,
} from "./lane-env";

describe("the load factor of an integration lane", () => {
  it("is one while the machine has a core for every runnable process", () => {
    expect(laneLoadFactor(0, 10)).toBe(1);
    expect(laneLoadFactor(10, 10)).toBe(1);
  });

  it("is the number of processes that wait for each core, rounded up", () => {
    expect(laneLoadFactor(10.5, 10)).toBe(2);
    expect(laneLoadFactor(70, 10)).toBe(7);
    expect(laneLoadFactor(6, 4)).toBe(2);
  });

  it("stops at ten, so a test that hangs still fails", () => {
    expect(laneLoadFactor(500, 10)).toBe(10);
  });

  it("is one when the machine reports no usable reading", () => {
    expect(laneLoadFactor(Number.NaN, 10)).toBe(1);
    expect(laneLoadFactor(5, 0)).toBe(1);
  });
});

describe("the limits a test file starts with", () => {
  it("are the lane's limits on an idle machine", () => {
    expect(stretchedLaneTimeouts(1)).toEqual({
      testTimeout: INTEGRATION_TEST_TIMEOUT_MS,
      hookTimeout: INTEGRATION_HOOK_TIMEOUT_MS,
    });
  });

  it("are both multiplied by the load factor", () => {
    expect(stretchedLaneTimeouts(7)).toEqual({ testTimeout: 210_000, hookTimeout: 420_000 });
  });
});
