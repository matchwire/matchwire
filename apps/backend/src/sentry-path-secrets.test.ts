import { SECRET_PATH_PATTERNS } from "@matchwire/observability/scrub";
import express from "express";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { topLayers } from "./testing/express-top-layers";

/**
 * Which URL paths of this app carry a secret, and whether the scrubber's list
 * of them is whole — the backend's half of the walk the web app makes in
 * `apps/web/app/sentry-path-secrets.test.ts`. A backend event carries its
 * request's URL as scheme, host and path, ids included; the one thing
 * replaced is a segment that opens something by being known (ADR-0020). The
 * scrubber names those paths, and this test walks every layer the community
 * app mounts — a route and a middleware mounted on a path alike — reading the
 * values each path takes as express parsed them (a `:name` segment by its
 * name, a splat by its index), so a path that takes a value is red here until
 * it is classified as a secret or as kept. Today no path takes one, and the
 * table below is empty on purpose: the first path that takes a value lands
 * here before it lands anywhere else.
 *
 * What the walk does not see: the routes an EE module adds from outside this
 * tree, whose paths are that repository's to classify.
 */

type Verdict = { secret: boolean; why: string };

/** Every value a mounted path takes, by the name express gives it: none today. */
const PATH_VALUES: Record<string, Verdict> = {};

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/** A URL in a pattern's shape, every value filled in. */
const sampleOf = (pattern: string) => pattern.replace(/:[\w-]+/g, "probe-secret-value");

// Every layer mounted on a path: the routes, and the middleware mounted on a
// prefix; a mount on every path (`fast_slash`) names no path and takes none.
const mounted = topLayers(createApp()).filter(({ regexp }) => regexp.fast_slash !== true);
const routePaths = mounted.flatMap(({ route }) => (route === undefined ? [] : [route]));

describe("URL paths that carry a secret", () => {
  it("classifies every value a mounted path takes", () => {
    // Not vacuous: the walk reaches the routes the app answers.
    expect(routePaths).toContain("/mcp");
    expect(routePaths).toContain("/webhooks/resend");
    // The app mounts no middleware on a path prefix today (the entrances'
    // parsers sit inside their routes), so that the walk reads the values of
    // such a mount too is shown on an app of this test's own.
    const probe = express();
    probe.use("/probe/:token", (_req, _res, next) => next());
    expect(
      topLayers(probe)
        .filter(({ route, regexp }) => route === undefined && regexp.fast_slash !== true)
        .flatMap(({ keys }) => keys),
    ).toEqual(["token"]);

    expect(sorted(mounted.flatMap(({ keys }) => keys))).toEqual(sorted(Object.keys(PATH_VALUES)));
  });

  it("answers none of the scrubber's secret paths", () => {
    // Not vacuous: a live route is found by the same match.
    const answering = (url: string) => mounted.filter(({ regexp }) => regexp.test(url));
    expect(answering("/mcp").map(({ route }) => route)).toContain("/mcp");

    for (const pattern of SECRET_PATH_PATTERNS) {
      expect(answering(sampleOf(pattern)), pattern).toEqual([]);
    }
  });

  it("names no path of this app in the scrubber's list", () => {
    const secretKeys = Object.entries(PATH_VALUES)
      .filter(([, verdict]) => verdict.secret)
      .map(([name]) => name);
    expect(mounted.filter(({ keys }) => keys.some((key) => secretKeys.includes(key)))).toEqual([]);
    for (const pattern of SECRET_PATH_PATTERNS) expect(routePaths).not.toContain(pattern);
  });
});
