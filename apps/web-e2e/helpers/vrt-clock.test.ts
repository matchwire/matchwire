import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const DAY = 86_400_000;
const jstDate = (date: Date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
const jstYear = (date: Date) =>
  Number(
    new Intl.DateTimeFormat("en", {
      timeZone: "Asia/Tokyo",
      year: "numeric",
    }).format(date),
  );

async function fixture(t: TestContext, start: string) {
  const root = await mkdtemp(join(tmpdir(), "vrt-clock-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.MW_VRT_NOW;
  delete process.env.MW_VRT_NOW;
  t.after(() => {
    if (prior === undefined) delete process.env.MW_VRT_NOW;
    else process.env.MW_VRT_NOW = prior;
  });
  t.mock.timers.enable({ apis: ["Date"], now: new Date(start) });
  const helpers = join(root, "helpers");
  await mkdir(helpers);
  for (const name of ["vrt-clock.ts", "vrt-setup.ts"]) {
    await copyFile(new URL(name, import.meta.url), join(helpers, name));
  }
  // Execute the actual modules with their relative state path inside our owned parent.
  const clock = (await import(
    pathToFileURL(join(helpers, "vrt-clock.ts")).href
  )) as typeof import("./vrt-clock.ts");
  const { setupVrtWorld } = (await import(
    pathToFileURL(join(helpers, "vrt-setup.ts")).href
  )) as typeof import("./vrt-setup.ts");
  const state = join(root, ".auth", "vrt-clock.json");
  const session = join(root, ".auth", "session.json");
  await mkdir(join(root, ".auth"));
  await writeFile(state, JSON.stringify({ fixedAt: "2000-01-01T00:00:00Z" }));
  await writeFile(session, "previous-run");
  assert.equal((await clock.readVrtClock()).getUTCFullYear(), 2000);
  return { clock, setupVrtWorld, state, session, reset: () => rm(session, { force: true }) };
}

for (const [name, start, captures] of [
  // clock-free: fixture() installs a Date mock before either actual module reads these instants.
  ["same day", "2026-10-23T14:50:00Z", ["2026-10-23T14:59:59Z"]],
  // clock-free: seed and capture both read the Date mock installed by fixture(), never wall time.
  ["JST midnight", "2026-10-23T14:59:59Z", ["2026-10-23T15:00:01Z", "2026-10-23T15:00:03Z"]],
  // clock-free: both year anchors and capture consume the fixture Date mock, including New Year.
  ["JST New Year", "2026-12-31T14:59:59Z", ["2026-12-31T15:00:01Z", "2026-12-31T15:00:03Z"]],
] as const) {
  test(`${name}: publish only the complete consistent world, retaining the later capture`, async (t) => {
    const f = await fixture(t, start);
    const events: string[] = [];
    const worlds: Array<{ anchor: Date; year: Date; capture: Date; lastWrite: Date }> = [];
    const close = await f.setupVrtWorld(async (retain) => {
      const attempt = worlds.length;
      await assert.rejects(readFile(f.session));
      await assert.rejects(readFile(f.state));
      events.push(`prepare${attempt}`);
      retain(async () => {
        events.push(`retire${attempt}`);
      });
      const anchor = f.clock.vrtDayAnchor();
      const year = f.clock.vrtClockYearInstant("01-20T10:00:00+09:00");
      const capture = new Date(captures[attempt] as string);
      const lastWrite = new Date(capture.getTime() - 500);
      t.mock.timers.setTime(lastWrite.getTime());
      await writeFile(f.session, `session${attempt}`);
      t.mock.timers.setTime(capture.getTime());
      worlds.push({ anchor, year, capture, lastWrite });
    }, f.reset);
    assert.equal(worlds.length, captures.length);
    const successful = worlds.at(-1);
    assert.ok(successful);
    const read = await f.clock.readVrtClock();
    assert.equal(read.toISOString(), successful.capture.toISOString());
    assert.equal(jstDate(successful.anchor), jstDate(read));
    assert.equal(jstYear(successful.year), jstYear(read));
    assert.deepEqual(
      [3, 5, 6].map((days) =>
        Math.floor((read.getTime() - (successful.anchor.getTime() - days * DAY)) / DAY),
      ),
      [3, 5, 6],
    );
    assert.ok(read >= successful.lastWrite);
    assert.equal(
      Math.floor((read.getTime() - (successful.lastWrite.getTime() - 3 * DAY)) / DAY),
      3,
    );
    assert.equal(await readFile(f.session, "utf8"), `session${worlds.length - 1}`);
    assert.deepEqual(
      events,
      worlds.length === 1 ? ["prepare0"] : ["prepare0", "retire0", "prepare1"],
    );
    if (worlds.length === 2)
      assert.notEqual(jstDate(worlds[0]!.anchor), jstDate(successful.anchor));
    await close();
    assert.equal(events.at(-1), `retire${worlds.length - 1}`);
  });
}

test("a second date crossing retires both worlds and leaves no readable clock/session", async (t) => {
  // clock-free: fixture() uses this value to install the Date mock before importing the actual modules.
  const f = await fixture(t, "2026-10-23T14:59:59Z");
  let attempts = 0;
  let retired = 0;
  await assert.rejects(
    f.setupVrtWorld(async (retain) => {
      attempts++;
      retain(async () => {
        retired++;
      });
      await writeFile(f.session, "discarded");
      t.mock.timers.setTime(new Date(`2026-10-${23 + attempts}T15:00:01Z`).getTime());
    }, f.reset),
    /seed=2026-10-25, capture=2026-10-26/,
  );
  assert.equal(attempts, 2);
  assert.equal(retired, 2);
  await assert.rejects(f.clock.readVrtClock(), /unreadable/);
  await assert.rejects(readFile(f.session));
});

for (const failure of ["setup", "retirement", "backwards"] as const) {
  test(`${failure} fails immediately and clears prior state`, async (t) => {
    // clock-free: fixture() uses this value to install the Date mock before importing the actual modules.
    const f = await fixture(t, "2026-10-23T14:59:59Z");
    let attempts = 0;
    const events: string[] = [];
    await assert.rejects(
      f.setupVrtWorld(async (retain) => {
        attempts++;
        retain(async () => {
          events.push("stub");
        });
        retain(async () => {
          events.push("browser");
          if (failure === "retirement") throw new Error("cannot retire");
        });
        await writeFile(f.session, "discarded");
        if (failure === "setup") throw new Error("auth/db failed");
        t.mock.timers.setTime(
          new Date(
            // clock-free: setTime changes the same Date mock the real clock helper reads.
            failure === "backwards" ? "2026-10-23T14:59:58Z" : "2026-10-23T15:00:01Z",
          ).getTime(),
        );
      }, f.reset),
      failure === "setup"
        ? /auth\/db failed/
        : failure === "retirement"
          ? /retirement failed/
          : /backwards/,
    );
    assert.equal(attempts, 1);
    assert.deepEqual(events, ["browser", "stub"]);
    await assert.rejects(f.clock.readVrtClock(), /unreadable/);
    await assert.rejects(readFile(f.session));
  });
}

test("override remains explicit and invalid overrides fail before preparation", async (t) => {
  // clock-free: fixture() uses this value to install the Date mock before importing the actual modules.
  const f = await fixture(t, "2026-10-23T14:59:59Z");
  process.env.MW_VRT_NOW = "2026-05-06T12:00:00+09:00";
  const close = await f.setupVrtWorld(async () => {
    // clock-free: this only advances the fixture Date mock; no DB or browser runs here.
    t.mock.timers.setTime(new Date("2026-10-24T15:00:01Z").getTime());
  }, f.reset);
  assert.equal(
    (await f.clock.readVrtClock()).toISOString(),
    new Date(process.env.MW_VRT_NOW).toISOString(),
  );
  await close();
  process.env.MW_VRT_NOW = "invalid";
  let prepared = false;
  await assert.rejects(
    f.setupVrtWorld(async () => {
      prepared = true;
    }, f.reset),
    /not an ISO-8601 instant/,
  );
  assert.equal(prepared, false);
  await assert.rejects(f.clock.readVrtClock(), /unreadable/);
});

test("both real VRT web-server definitions override an enabled parent Redis pair", () => {
  const probe = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    import config from ${JSON.stringify(new URL("../playwright.vrt.config.ts", import.meta.url).href)};
    assert.equal(config.webServer.length, 2);
    for (const server of config.webServer) {
      const inherited = { ...process.env, ...server.env };
      assert.equal(inherited.UPSTASH_REDIS_REST_URL, "");
      assert.equal(inherited.UPSTASH_REDIS_REST_TOKEN, "");
    }
  `,
    ],
    {
      env: {
        ...process.env,
        UPSTASH_REDIS_REST_URL: "https://cache.invalid",
        UPSTASH_REDIS_REST_TOKEN: "fixture",
      },
      encoding: "utf8",
    },
  );
  assert.equal(probe.status, 0, probe.stderr);
});
