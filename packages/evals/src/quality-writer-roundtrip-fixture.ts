import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "./quality-artifacts";
import type { Finding } from "./quality-writer-contract";
import { GitHubQualityWriter } from "./quality-github-writer";
import { config, nativeFixture } from "./quality-github-fixture";

/** Local adapter proof only: no credentials or network. Returns the bytes downloaded last. */
export async function roundtripWriterOriginal(
  original: unknown,
  finding: Finding,
): Promise<Buffer> {
  const bytes = Buffer.isBuffer(original)
    ? Buffer.from(original)
    : Buffer.from(JSON.stringify(original));
  assert.equal(hash(bytes), finding.originalDigest);
  const root = mkdtempSync(join(tmpdir(), "quality-writer-roundtrip-"));
  try {
    const input = { ...finding, repository: config.repository };
    const g = nativeFixture();
    const downloads: Buffer[] = [];
    const writer = () => {
      const transport = g.transport();
      return new GitHubQualityWriter(
        {
          ...transport,
          download: async (...args) => {
            const downloaded = await transport.download(...args);
            downloads.push(Buffer.from(downloaded));
            return downloaded;
          },
        },
        config,
        root,
      );
    };
    for (const boundary of ["create", "upload", "comment"]) g.lose.add(boundary);
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = await writer().run(input, bytes);
      assert.equal(result.state, attempt === 3 ? "complete" : "pending");
    }
    assert.equal((await writer().run(input, bytes)).state, "complete");
    assert.equal(g.issues.length, 1);
    assert.equal(g.assets.length, 1);
    assert.equal(g.comments.length, 1);
    assert.equal(g.calls.filter((c) => c === "upload").length, 1);
    const downloaded = downloads.at(-1);
    assert.ok(downloaded);
    assert.deepEqual(downloaded, bytes);
    assert.equal(hash(downloaded), finding.originalDigest);
    return downloaded;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
