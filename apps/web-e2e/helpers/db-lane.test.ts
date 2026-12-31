import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  databaseUrlForProject,
  E2E_DATABASE_URL,
  E2E_SECOND_COLUMN,
  E2E_SECOND_DATABASE_URL,
  pinnedDatabaseUrl,
} from "./db.ts";

test("the two pinned lanes have different databases", () => {
  assert.notEqual(E2E_SECOND_DATABASE_URL, E2E_DATABASE_URL);
});

test("a project of the second column seeds the second pinned lane's database", () => {
  assert.equal(databaseUrlForProject(E2E_SECOND_COLUMN), E2E_SECOND_DATABASE_URL);
  assert.equal(databaseUrlForProject({ ...E2E_SECOND_COLUMN, other: 1 }), E2E_SECOND_DATABASE_URL);
});

test("every other project seeds the pinned lane's database", () => {
  assert.equal(databaseUrlForProject({}), E2E_DATABASE_URL);
  assert.equal(databaseUrlForProject({ e2ePinnedLane: "first" }), E2E_DATABASE_URL);
});

test("outside the runner there is no project, and the answer is the pinned lane's", () => {
  const inherited = process.env.TEST_WORKER_INDEX;
  delete process.env.TEST_WORKER_INDEX;
  try {
    assert.equal(pinnedDatabaseUrl(), E2E_DATABASE_URL);
  } finally {
    if (inherited !== undefined) process.env.TEST_WORKER_INDEX = inherited;
  }
});

test("in a worker with no test running the question is refused, not answered with the pinned lane", () => {
  const inherited = process.env.TEST_WORKER_INDEX;
  process.env.TEST_WORKER_INDEX = "0";
  try {
    assert.throws(() => pinnedDatabaseUrl(), /no test running/);
  } finally {
    if (inherited === undefined) delete process.env.TEST_WORKER_INDEX;
    else process.env.TEST_WORKER_INDEX = inherited;
  }
});
