import { STRING_SHORT_MAX_LENGTH, URL_MAX_LENGTH } from "@matchwire/schema";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { hash } from "./quality-artifacts";
import { DOCUMENT_BYTES, STORE_BYTES } from "./quality-storage";
import { WriterFault } from "./quality-writer-contract";
import { API, get, nativeId, pages, type GitHubTransport } from "./quality-github-transport";
import {
  ownerRef,
  repoPath,
  resolveScope,
  githubDestination,
  type GitHubScope,
} from "./quality-github-scope";

export const assetSchema = z.object({
  id: nativeId,
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative().safe(),
  state: z.enum(["uploaded", "starter"]),
  created_at: z.iso.datetime(),
  url: z.string().url().max(URL_MAX_LENGTH),
});
export type GitHubAsset = z.infer<typeof assetSchema>;
/** Supplied by the trusted manifest/checkpoint owner; never inferred from names or uploader. */
export interface GitHubRetention {
  view(): Promise<{
    complete: boolean;
    owned: GitHubAsset[];
    protectedIds: number[];
    pendingNames: string[];
    unknownDeletes: number[];
  }>;
  intent(asset: GitHubAsset): Promise<void>;
  confirmed(id: number): Promise<void>;
}
const sevenDays = 7 * 24 * 60 * 60 * 1000;
export class GitHubOriginals {
  constructor(
    private transport: GitHubTransport,
    private scope: GitHubScope,
    private retention?: GitHubRetention,
    private now: () => number = Date.now,
  ) {
    this.scope = githubDestination(scope);
  }
  private path(id: number) {
    return `${repoPath(this.scope)}/releases/assets/${id}`;
  }
  reference(id: number) {
    return `github-asset:${this.scope.repositoryId}:${this.scope.releaseId}:${id}`;
  }
  private id(reference: string) {
    const match = /^github-asset:([1-9][0-9]*):([1-9][0-9]*):([1-9][0-9]*)$/.exec(reference);
    if (
      !match ||
      Number(match[1]) !== this.scope.repositoryId ||
      Number(match[2]) !== this.scope.releaseId
    )
      throw new WriterFault("original-scope-mismatch");
    return nativeId.parse(Number(match[3]));
  }
  private check(asset: GitHubAsset) {
    if (asset.url !== `${API}${this.path(asset.id)}`)
      throw new WriterFault("original-scope-mismatch");
    return asset;
  }
  async list() {
    return (
      await pages(
        this.transport,
        `${repoPath(this.scope)}/releases/${this.scope.releaseId}/assets`,
        assetSchema,
        this.scope,
      )
    ).map((a) => this.check(a));
  }
  private prefix(owner: string) {
    const ref = ownerRef(owner, this.scope);
    return `quality-${hash(Buffer.from(JSON.stringify(this.scope))).slice(7)}-${ref.id}-`;
  }
  name(owner: string, digest: string) {
    z.string()
      .max(STRING_SHORT_MAX_LENGTH)
      .regex(/^sha256:[a-f0-9]{64}$/)
      .parse(digest);
    return `${this.prefix(owner)}${digest.slice(7)}.json`;
  }
  originals(owner: string, assets: GitHubAsset[]) {
    return assets
      .filter((a) => a.name.startsWith(this.prefix(owner)))
      .map((a) => {
        const digest = a.name.slice(this.prefix(owner).length, -5);
        if (!a.name.endsWith(".json") || !/^[a-f0-9]{64}$/.test(digest) || a.state !== "uploaded")
          throw new WriterFault("original-unconfirmed");
        return { id: this.reference(a.id), title: `quality-original:sha256:${digest}` };
      });
  }
  async cleanup(currentName: string) {
    if (!this.retention) return;
    await resolveScope(this.transport, this.scope);
    const first = await this.retention.view();
    if (!first.complete) return;
    for (const owned of first.owned) {
      if (owned.name === currentName) continue;
      const view = await this.retention.view();
      if (
        !view.complete ||
        view.protectedIds.includes(owned.id) ||
        view.pendingNames.includes(owned.name)
      )
        continue;
      const retained = view.owned.find((a) => a.id === owned.id);
      if (!retained || !isDeepStrictEqual(retained, owned))
        throw new WriterFault("cleanup-ownership-changed");
      const reply = await this.transport.json("GET", this.path(owned.id));
      if (reply.status === 404 && view.unknownDeletes.includes(owned.id)) {
        if ((await this.list()).some((a) => a.id === owned.id))
          throw new WriterFault("cleanup-read-unconfirmed");
        await this.retention.confirmed(owned.id);
        continue;
      }
      if (reply.status !== 200) throw new WriterFault("cleanup-read-unconfirmed");
      const live = this.check(assetSchema.parse(reply.data));
      if (!(await this.list()).some((a) => isDeepStrictEqual(a, live)))
        throw new WriterFault("cleanup-container-mismatch");
      if (!isDeepStrictEqual(live, owned)) throw new WriterFault("cleanup-identity-changed");
      if (view.unknownDeletes.includes(owned.id)) throw new WriterFault("cleanup-response-unknown");
      if (this.now() - Date.parse(live.created_at) < sevenDays) continue;
      const last = await this.retention.view();
      if (
        !last.complete ||
        last.protectedIds.includes(owned.id) ||
        last.pendingNames.includes(owned.name) ||
        !last.owned.some((a) => isDeepStrictEqual(a, live))
      )
        continue;
      if (last.unknownDeletes.includes(owned.id)) throw new WriterFault("cleanup-response-unknown");
      await this.retention.intent(live);
      try {
        await this.transport.json("DELETE", this.path(live.id));
      } catch {
        /* Read back unknown replies before considering any future mutation. */
      }
      const after = await this.transport.json("GET", this.path(live.id));
      if (after.status !== 404) throw new WriterFault("cleanup-response-unknown");
      // Confirm membership absence as well: a denied object read is not deletion proof.
      if ((await this.list()).some((a) => a.id === live.id))
        throw new WriterFault("cleanup-read-unconfirmed");
      await this.retention.confirmed(live.id);
    }
  }
  async prepare(owner: string, original: Buffer, title: string) {
    const digest = hash(original),
      name = this.name(owner, digest);
    if (title !== `quality-original:${digest}` || original.length > DOCUMENT_BYTES)
      throw new WriterFault("original-mismatch");
    return {
      reference: `github-upload:${this.scope.repositoryId}:${this.scope.releaseId}:${name}`,
      transfer: async () => {
        await resolveScope(this.transport, this.scope);
        await this.cleanup(name);
        const before = await this.list();
        if (before.some((a) => a.name === name)) throw new WriterFault("original-name-conflict");
        if (before.reduce((n, a) => n + a.size, original.length) > STORE_BYTES)
          throw new WriterFault("original-capacity");
        const url = new URL(
          `https://uploads.github.com${repoPath(this.scope)}/releases/${this.scope.releaseId}/assets`,
        );
        url.searchParams.set("name", name);
        const uploaded = this.check(
          assetSchema.parse(await this.transport.upload(url.href, original)),
        );
        if (
          uploaded.name !== name ||
          uploaded.state !== "uploaded" ||
          uploaded.size !== original.length
        )
          throw new WriterFault("original-unconfirmed");
        const after = await this.list();
        if (after.reduce((n, a) => n + a.size, 0) > STORE_BYTES)
          throw new WriterFault("original-capacity");
        if (
          after.filter((a) => a.name === name).length !== 1 ||
          !after.some((a) => a.id === uploaded.id)
        )
          throw new WriterFault("original-unconfirmed");
      },
    };
  }
  async publish(owner: string, reference: string, title: string) {
    const name = this.name(owner, title.slice("quality-original:".length));
    if (reference !== `github-upload:${this.scope.repositoryId}:${this.scope.releaseId}:${name}`)
      throw new WriterFault("original-scope-mismatch");
    const candidates = (await this.list()).filter((a) => a.name === name);
    const asset = candidates[0];
    if (candidates.length !== 1 || !asset || asset.state !== "uploaded")
      throw new WriterFault("original-unconfirmed");
    return this.reference(asset.id);
  }
  async verify(reference: string, title: string, size: number, digest: string) {
    const id = this.id(reference),
      assets = await this.list(),
      listed = assets.find((a) => a.id === id);
    if (assets.reduce((n, a) => n + a.size, 0) > STORE_BYTES)
      throw new WriterFault("original-capacity");
    if (
      listed?.state !== "uploaded" ||
      listed.size !== size ||
      size > DOCUMENT_BYTES ||
      !listed.name.endsWith(`-${digest.slice(7)}.json`) ||
      title !== `quality-original:${digest}`
    )
      throw new WriterFault("original-mismatch");
    const live = this.check(assetSchema.parse(await get(this.transport, this.path(id))));
    if (!isDeepStrictEqual(live, listed)) throw new WriterFault("original-mismatch");
    const data = await this.transport.download(this.path(id), size);
    if (data.length !== size || hash(data) !== digest)
      throw new WriterFault("original-digest-mismatch");
    return live;
  }
}
