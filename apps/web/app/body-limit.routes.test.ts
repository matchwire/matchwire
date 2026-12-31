import { AVATAR_MAX_UPLOAD_BYTES, IMPORT_PASTE_MAX_CHARS } from "@matchwire/schema";
import type { RouteConfigEntry } from "@react-router/dev/routes";
import { describe, expect, it } from "vitest";
import { routeTree } from "../server-access-log";
import {
  AVATAR_BODY_LIMIT_BYTES,
  bodyLimitFor,
  DEFAULT_BODY_LIMIT_BYTES,
  IMPORT_BATCH_BODY_LIMIT_BYTES,
  RAISED_BODY_LIMITS,
  SINGLE_DOCUMENT_BODY_LIMIT_BYTES,
} from "../server-body-limit";
import { SAML_ACS_BODY_MAX_BYTES } from "./auth/staff-saml.server";
import {
  ORG_IMPORT_DOCUMENT_MAX_BYTES,
  ORG_IMPORT_SOURCES_MAX_PER_REQUEST,
} from "./company-import.server";
import { IMPORT_SOURCES_MAX_PER_REQUEST } from "./import-tray.server";
import {
  IMPORT_DOCUMENT_MAX_BYTES,
  IMPORT_SOURCES_MAX_PER_REQUEST as SHARED_IMPORT_SOURCES_MAX_PER_REQUEST,
} from "./lib/import-documents";
import { coreRoutes } from "./routes";
import { MAX_ENVELOPE_BYTES } from "./routes/api-tunnel";

/**
 * The server's body ceilings and the route table, held together. The gate's
 * own test (`server-body-limit.test.ts`) drives it over a manifest written by
 * hand, so it cannot see a route the real table registers falling under the
 * wrong ceiling — a file-taking route renamed out of the table of raised
 * ceilings would be answered 413 for every legitimate upload.
 *
 * Held here, over every route of the core table: the routes held to a raised
 * ceiling are exactly the seven spelled below, by the id and the path the
 * table gives them; every other route, a data request to it included, and a
 * path no route answers are held to the default. And each ceiling stands over
 * the arithmetic floor of what its routes promise.
 *
 * What this file does not see: whether a route reads files at all — a NEW
 * route that takes an upload is held to the default until it is written into
 * the table and below; that each raised route checks the session before it
 * reads its body (`body-limit.integration.test.ts`); and routes an EE module
 * adds, which are held to the default.
 */

/** Every route held to a raised ceiling: its id, the path the table registers it at, and what it takes. */
const RAISED: Record<string, { path: string; limit: number; takes: string }> = {
  "routes/api-settings-account": {
    path: "api/settings-account",
    limit: AVATAR_BODY_LIMIT_BYTES,
    takes: "the candidate's avatar image",
  },
  "routes/api-org-settings-account": {
    path: "api/org-settings-account",
    limit: AVATAR_BODY_LIMIT_BYTES,
    takes: "the staff member's avatar image",
  },
  "routes/decisions": {
    path: "decisions",
    limit: SINGLE_DOCUMENT_BODY_LIMIT_BYTES,
    takes: "one document attached to a material answer",
  },
  "routes/profile": {
    path: "profile",
    limit: IMPORT_BATCH_BODY_LIMIT_BYTES,
    takes: "the candidate's import batch",
  },
  "routes/company": {
    path: "company",
    limit: IMPORT_BATCH_BODY_LIMIT_BYTES,
    takes: "the company's import batch",
  },
  "routes/job-new": {
    path: "jobs/new",
    limit: IMPORT_BATCH_BODY_LIMIT_BYTES,
    takes: "a new job's import batch",
  },
  "routes/job-brief": {
    path: "jobs/:jobId/brief",
    limit: IMPORT_BATCH_BODY_LIMIT_BYTES,
    takes: "a job brief's import batch",
  },
};

/** The id the build's manifest gives a route: the one the table names, else its file without the extension. */
const idOf = (entry: RouteConfigEntry) => entry.id ?? entry.file.replace(/\.[^./]+$/, "");

interface Walked {
  id: string;
  /** The full path, nesting resolved, as the table spells it. */
  path: string;
}

/** Every route of the table that has a path, layouts with a path included. */
function walk(entries: RouteConfigEntry[], parent = ""): Walked[] {
  return entries.flatMap((entry) => {
    const path = [parent, entry.path].filter(Boolean).join("/");
    return [
      ...(entry.path ? [{ id: idOf(entry), path }] : []),
      ...walk(entry.children ?? [], path),
    ];
  });
}

/** The table as the build's flat manifest carries it — the shape the production server reads. */
function manifest(entries: RouteConfigEntry[], parentId = "root") {
  const rows: Record<string, { id: string; parentId?: string; path?: string; index?: boolean }> =
    parentId === "root" ? { root: { id: "root", path: "" } } : {};
  for (const entry of entries) {
    const id = idOf(entry);
    rows[id] = { id, parentId, path: entry.path, index: entry.index };
    Object.assign(rows, manifest(entry.children ?? [], id));
  }
  return rows;
}

/** A URL path a route's pattern answers: every value filled in, a splat given two segments. */
const sampleOf = (pattern: string) =>
  `/${pattern.replace(/:[\w-]+\??/g, "probe-value").replace(/\*$/, "probe-rest/more")}`;

const walked = walk(coreRoutes);
const tree = routeTree(manifest(coreRoutes));

describe("the body ceilings over the core route table", () => {
  it("holds exactly the seven upload routes to a raised ceiling, and every other route to the default", () => {
    // Not vacuous: the walk reaches the table, down to nested routes, and ids are unique.
    expect(walked.length).toBeGreaterThan(100);
    expect(walked.map(({ path }) => path)).toContain("org/members/invitations/:invitationId/url");
    expect(new Set(walked.map(({ id }) => id)).size).toBe(walked.length);

    const raised: string[] = [];
    let held = 0;
    for (const { id, path } of walked) {
      const url = sampleOf(path);
      const expected = RAISED[id]?.path === path ? RAISED[id].limit : DEFAULT_BODY_LIMIT_BYTES;
      // Held per registration: a listed id registered at another path is red, and so is any
      // other route the table of ceilings raises.
      expect(bodyLimitFor(tree, url), `${url} (${id})`).toBe(expected);
      // A data request is held to its route's ceiling, never to the default's or a neighbour's.
      expect(bodyLimitFor(tree, `${url}.data`), `${url}.data (${id})`).toBe(expected);
      if (expected === DEFAULT_BODY_LIMIT_BYTES) held += 1;
      else raised.push(id);
    }

    expect(raised.sort()).toEqual(Object.keys(RAISED).sort());
    expect(Object.keys(RAISED)).toHaveLength(7);
    expect(held).toBe(walked.length - 7);
    expect(held).toBeGreaterThan(100);
  });

  it("names the same routes as the server's table, at the same ceilings", () => {
    expect(RAISED_BODY_LIMITS).toEqual(
      Object.fromEntries(Object.entries(RAISED).map(([id, { limit }]) => [id, limit])),
    );
  });

  it("holds the staff registration of the decisions module, which takes no file, to the default", () => {
    expect(walked).toContainEqual({ id: "routes/org-decisions", path: "org/decisions" });
    expect(bodyLimitFor(tree, "/org/decisions")).toBe(DEFAULT_BODY_LIMIT_BYTES);
    expect(bodyLimitFor(tree, "/decisions")).toBe(SINGLE_DOCUMENT_BODY_LIMIT_BYTES);
  });

  it("holds a path no route answers to the default", () => {
    expect(bodyLimitFor(tree, "/no/such/route")).toBe(DEFAULT_BODY_LIMIT_BYTES);
    expect(bodyLimitFor(tree, "/")).toBe(DEFAULT_BODY_LIMIT_BYTES);
  });
});

describe("each ceiling stands over what its routes promise", () => {
  /** A multipart frame around the files: boundaries, part headers and the form's small fields. */
  const FRAME = 64 * 1024;
  /** The form encoding's worst case: one UTF-16 code unit as three UTF-8 bytes, each `%XX`. */
  const FORM_BYTES_PER_CHAR = 9;

  it("the default takes the heaviest plain form and the two bodies that check their own size", () => {
    expect(DEFAULT_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(
      IMPORT_PASTE_MAX_CHARS * FORM_BYTES_PER_CHAR,
    );
    expect(DEFAULT_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(SAML_ACS_BODY_MAX_BYTES);
    expect(DEFAULT_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(MAX_ENVELOPE_BYTES);
  });

  it("the avatar ceiling takes the largest image the product accepts", () => {
    expect(AVATAR_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(AVATAR_MAX_UPLOAD_BYTES + FRAME);
  });

  it("the single-document ceiling takes the largest document the product accepts", () => {
    expect(SINGLE_DOCUMENT_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(
      IMPORT_DOCUMENT_MAX_BYTES + FRAME,
    );
  });

  it("the import ceiling takes a full batch of the largest documents, on both realms", () => {
    expect(IMPORT_BATCH_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(
      IMPORT_SOURCES_MAX_PER_REQUEST * IMPORT_DOCUMENT_MAX_BYTES + FRAME,
    );
    expect(IMPORT_BATCH_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(
      ORG_IMPORT_SOURCES_MAX_PER_REQUEST * ORG_IMPORT_DOCUMENT_MAX_BYTES + FRAME,
    );
  });

  it("both realms' servers read the one count and the one size the staging face refuses at", () => {
    expect(ORG_IMPORT_SOURCES_MAX_PER_REQUEST).toBe(SHARED_IMPORT_SOURCES_MAX_PER_REQUEST);
    expect(IMPORT_SOURCES_MAX_PER_REQUEST).toBe(SHARED_IMPORT_SOURCES_MAX_PER_REQUEST);
    expect(ORG_IMPORT_DOCUMENT_MAX_BYTES).toBe(IMPORT_DOCUMENT_MAX_BYTES);
    // What the staging face lets through as files alone stays inside the import ceiling.
    expect(SHARED_IMPORT_SOURCES_MAX_PER_REQUEST * IMPORT_DOCUMENT_MAX_BYTES).toBeLessThan(
      IMPORT_BATCH_BODY_LIMIT_BYTES,
    );
  });

  it("no ceiling is below the default, and none is raised past the import batch", () => {
    for (const limit of Object.values(RAISED_BODY_LIMITS)) {
      expect(limit).toBeGreaterThan(DEFAULT_BODY_LIMIT_BYTES);
      expect(limit).toBeLessThanOrEqual(IMPORT_BATCH_BODY_LIMIT_BYTES);
    }
  });
});
