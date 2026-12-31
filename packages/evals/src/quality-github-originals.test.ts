import { expect, test } from "vitest";
import { GitHubOriginals, type GitHubRetention } from "./quality-github-originals";
import { config, nativeAsset, nativeFixture, original } from "./quality-github-fixture";
import { hash } from "./quality-artifacts";
import { DOCUMENT_BYTES, STORE_BYTES } from "./quality-storage";
const week = 7 * 86400_000,
  owner = "github:11:101:1",
  title = `quality-original:${hash(original)}`;
function retention(f: ReturnType<typeof nativeFixture>) {
  const view = {
    complete: true,
    owned: structuredClone(f.assets),
    protectedIds: [] as number[],
    pendingNames: [] as string[],
    unknownDeletes: [] as number[],
  };
  const confirmed: number[] = [];
  const policy: GitHubRetention = {
    view: async () => structuredClone(view),
    intent: async (a) => {
      view.unknownDeletes.push(a.id);
    },
    confirmed: async (id) => {
      confirmed.push(id);
      view.owned = view.owned.filter((a) => a.id !== id);
      view.unknownDeletes = view.unknownDeletes.filter((i) => i !== id);
    },
  };
  return { view, policy, confirmed };
}
test.each([week - 1, week, 30 * 86400_000, 31 * 86400_000])(
  "expiry boundary %s deletes only expired owned unreferenced assets",
  async (now) => {
    const f = nativeFixture();
    f.assets.push(nativeAsset());
    const r = retention(f);
    f.assets.push(nativeAsset(302, "unknown.json"));
    await new GitHubOriginals(f.transport(), config, r.policy, () => now).cleanup("current");
    expect(f.assets.map((a) => a.id)).toEqual(now < week ? [301, 302] : [302]);
    expect(r.confirmed).toEqual(now < week ? [] : [301]);
  },
);
test.each(["incomplete", "current", "pending", "missing"])(
  "%s protection retains originals past ordinary and summary expiry",
  async (mode) => {
    const f = nativeFixture();
    f.assets.push(nativeAsset());
    const r = retention(f);
    if (mode === "incomplete") r.view.complete = false;
    if (mode === "current") r.view.protectedIds = [301];
    if (mode === "pending") r.view.pendingNames = ["foreign.json"];
    await new GitHubOriginals(
      f.transport(),
      config,
      mode === "missing" ? undefined : r.policy,
      () => 40 * 86400_000,
    ).cleanup("current");
    expect(f.assets).toHaveLength(1);
    expect(r.confirmed).toEqual([]);
  },
);
test("lost DELETE reply is read back once; unresolved unknown survives fresh instance without repeat", async () => {
  const f = nativeFixture();
  f.assets.push(nativeAsset());
  const r = retention(f);
  f.lose.add("delete");
  await new GitHubOriginals(f.transport(), config, r.policy, () => week).cleanup("current");
  expect(r.confirmed).toEqual([301]);
  expect(f.calls.filter((c) => c.startsWith("DELETE"))).toHaveLength(1);
  f.assets.push(nativeAsset());
  const pending = retention(f);
  pending.view.unknownDeletes = [301];
  await expect(
    new GitHubOriginals(f.transport(), config, pending.policy, () => week).cleanup("current"),
  ).rejects.toThrow("cleanup-response-unknown");
  expect(f.calls.filter((c) => c.startsWith("DELETE"))).toHaveLength(1);
});
test("changed protection or ownership just before delete prevents removal", async () => {
  const f = nativeFixture();
  f.assets.push(nativeAsset());
  const r = retention(f);
  let reads = 0;
  const policy = {
    ...r.policy,
    view: async () => {
      if (++reads === 3) r.view.protectedIds.push(301);
      return structuredClone(r.view);
    },
  };
  await new GitHubOriginals(f.transport(), config, policy, () => week).cleanup("current");
  expect(f.assets).toHaveLength(1);
  f.assets[0] = { ...nativeAsset(), size: 11 };
  await expect(
    new GitHubOriginals(
      f.transport(),
      config,
      retention({ ...f, assets: [nativeAsset()] }).policy,
      () => week,
    ).cleanup("current"),
  ).rejects.toThrow();
  expect(f.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
});
test("container capacity refuses an asset of unknown size", async () => {
  const f = nativeFixture();
  f.override((_m, p) =>
    p.includes("/assets?")
      ? { status: 200, data: [{ ...nativeAsset(), size: undefined }], link: null }
      : undefined,
  );
  await expect(
    (await new GitHubOriginals(f.transport(), config).prepare(owner, original, title)).transfer(),
  ).rejects.toThrow();
  expect(f.calls).not.toContain("upload");
});
test("exact byte and container boundaries permit upload, oversize originals refuse", async () => {
  const f = nativeFixture();
  f.assets.push(nativeAsset(999, "foreign", STORE_BYTES - original.length));
  const store = new GitHubOriginals(f.transport(), config),
    prepared = await store.prepare(owner, original, title);
  await prepared.transfer();
  const reference = await store.publish(owner, prepared.reference, title);
  await store.verify(reference, title, original.length, hash(original));
  await expect(store.prepare(owner, Buffer.alloc(DOCUMENT_BYTES + 1), title)).rejects.toThrow();
  f.contents.set(302, Buffer.from("damage"));
  await expect(store.verify(reference, title, original.length, hash(original))).rejects.toThrow();
});
test("cleanup failure keeps reference and full capacity stays pending", async () => {
  const f = nativeFixture();
  f.assets.push(nativeAsset(301, "foreign", STORE_BYTES));
  const r = retention(f);
  f.override((method) => (method === "DELETE" ? { status: 403, data: {}, link: null } : undefined));
  await expect(
    (
      await new GitHubOriginals(f.transport(), config, r.policy, () => week).prepare(
        owner,
        original,
        title,
      )
    ).transfer(),
  ).rejects.toThrow();
  expect(r.view.owned).toHaveLength(1);
  expect(r.view.unknownDeletes).toEqual([301]);
  expect(r.confirmed).toEqual([]);
  expect(f.calls).not.toContain("upload");
});

test("an unknown delete discovered in the final view is never repeated", async () => {
  const f = nativeFixture();
  f.assets.push(nativeAsset());
  const r = retention(f);
  let reads = 0;
  const policy = {
    ...r.policy,
    view: async () => {
      if (++reads === 3) r.view.unknownDeletes.push(301);
      return structuredClone(r.view);
    },
  };
  await expect(
    new GitHubOriginals(f.transport(), config, policy, () => week).cleanup("current"),
  ).rejects.toThrow("cleanup-response-unknown");
  expect(f.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
  expect(r.confirmed).toEqual([]);
});

test("page-two ballast and starter count toward capacity", async () => {
  for (const state of ["uploaded", "starter"] as const) {
    const f = nativeFixture();
    f.override((_method, path) => {
      if (!path.includes("/releases/22/assets?")) return undefined;
      return path.endsWith("page=1")
        ? {
            status: 200,
            data: [nativeAsset(700, "first", 1)],
            link: '<https://api.github.com/repositories/11/releases/22/assets?per_page=100&page=2>; rel="next"',
          }
        : {
            status: 200,
            data: [
              { ...nativeAsset(701, "second", STORE_BYTES - original.length), state },
              ...Array.from({ length: 99 }, (_, i) => nativeAsset(800 + i, "ballast", 1)),
            ],
            link: null,
          };
    });
    const prepared = await new GitHubOriginals(f.transport(), config).prepare(
      "github:11:101:1",
      original,
      `quality-original:${hash(original)}`,
    );
    await expect(prepared.transfer()).rejects.toThrow("original-capacity");
    expect(f.calls).not.toContain("upload");
    expect(f.calls.some((c) => c.endsWith("page=2"))).toBe(true);
  }
});
test("second-page surviving object prevents unknown-delete confirmation", async () => {
  const f = nativeFixture(),
    asset = nativeAsset(301),
    confirmed: number[] = [];
  f.override((_method, path) => {
    if (path.endsWith("/releases/assets/301")) return { status: 404, data: {}, link: null };
    if (!path.includes("/releases/22/assets?")) return undefined;
    return path.endsWith("page=1")
      ? {
          status: 200,
          data: [nativeAsset(700)],
          link: '<https://api.github.com/repositories/11/releases/22/assets?per_page=100&page=2>; rel="next"',
        }
      : { status: 200, data: [asset], link: null };
  });
  const retention = {
    view: async () => ({
      complete: true,
      owned: [asset],
      protectedIds: [],
      pendingNames: [],
      unknownDeletes: [301],
    }),
    intent: async () => {},
    confirmed: async (id: number) => {
      confirmed.push(id);
    },
  };
  await expect(
    new GitHubOriginals(f.transport(), config, retention).cleanup("new"),
  ).rejects.toThrow("cleanup-read-unconfirmed");
  expect(confirmed).toEqual([]);
  expect(f.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
});
