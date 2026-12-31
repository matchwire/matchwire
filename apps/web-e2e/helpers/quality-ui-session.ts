import "../../backend/src/testing/edition-setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hashOAuthToken } from "@matchwire/db";
import { hashPassword } from "better-auth/crypto";
import { chromium, type Page } from "quality-playwright";
import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createPartyWorld,
  type PartyWorld,
} from "../../backend/src/testing/quality-party-world.ts";
import {
  QualityCleanupFailure,
  QualityResources,
} from "../../backend/src/testing/quality-resources.ts";
import { ownedCookies, QualityBrowserOwner } from "./quality-browser-owner.ts";
import { openUiBoundary } from "./quality-ui-boundary.ts";
import { UI_PARTY, UI_TRIAL_WORLDS } from "./quality-ui-world.ts";

export class UiPersistenceViolation extends Error {}

/**
 * Only the owning fixture prepares credentials; sign-in itself uses the production form.
 * A failed open closes what it registered and rejects with `QualityCleanupFailure`
 * when that close, or the world's own after a failed start, was not clean; any
 * other rejection has released everything the session registered, and the world
 * too when the open created it (a caller that passes its world closes it).
 */
export async function openUiSession(options: {
  seed: number;
  sourceSha: string;
  executionSha: string;
  deadline: number;
  signal: AbortSignal;
  temporary: string;
  beforeCall: (kind: "actor" | "locator") => void;
  secrets?: readonly string[];
  /** A mixed trial owns this world; closing its UI releases only the browser resources. */
  world?: PartyWorld;
  parentOwnsProcessGroup?: boolean;
  browserEndpoint?: (launch: {
    proxy: { server: string; bypass: string };
    timeout: number;
  }) => Promise<string>;
  /** Controlled integration faults only; never provided by actor input or the CLI. */
  afterSignin?: (page: Page) => Promise<void>;
}) {
  const resources = new QualityResources();
  const measurements = { signinActions: 0, identityChecks: 0 };
  const signin = async (action: () => Promise<unknown>) => {
    measurements.signinActions++;
    await action();
  };
  let closing: Promise<boolean> | undefined;
  const close = () => (closing ??= resources.close());
  try {
    const world =
      options.world ??
      (await createPartyWorld({
        ...options,
        variant: UI_TRIAL_WORLDS.explore.variant,
        budgetMs: Math.min(1800000, options.deadline - Date.now()),
      }));
    if (!options.world) resources.add(() => world.close());
    assert.equal(world.metadata.variant, UI_TRIAL_WORLDS.explore.variant);
    assert.equal(world.metadata.seed, options.seed);
    assert.equal(world.metadata.sourceSha, options.sourceSha);
    assert.equal(world.metadata.executionSha, options.executionSha);
    const pool = world.owner.database.pool,
      token = world.owner.connection(UI_PARTY).authorization.slice(7);
    const identity = await pool.query<{ id: string; person_id: string; email: string }>(
      "SELECT u.id,u.person_id,lower(u.email) AS email FROM candidate_auth_users u JOIN candidate_auth_oauth_access_tokens o ON o.user_id=u.id WHERE o.token=$1",
      [hashOAuthToken(token)],
    );
    assert.equal(identity.rows.length, 1);
    const user = identity.rows[0];
    assert.ok(user);
    assert.equal(user.person_id, world.owner.refs.get(UI_PARTY));
    const password = randomUUID();
    await pool.query("UPDATE candidate_auth_users SET email=$1,email_verified=true WHERE id=$2", [
      user.email,
      user.id,
    ]);
    await pool.query(
      "INSERT INTO candidate_auth_accounts (account_id,provider_id,user_id,password) VALUES ($1::text,'credential',$1::uuid,$2)",
      [user.id, await hashPassword(password)],
    );
    await pool.query("UPDATE persons SET onboarded_at=now() WHERE id=$1", [user.person_id]);
    const owner = new QualityBrowserOwner({
      deadline: options.deadline,
      signal: options.signal,
      locale: "en-US",
      timezoneId: "Asia/Tokyo",
      parentOwnsProcessGroup: options.parentOwnsProcessGroup,
    });
    resources.add(async () => {
      assert.equal(await owner.close(), true);
    });
    const origin = await owner.startWeb(world.owner.database.url);
    const lane = await owner.startBrowserWith<Page>(origin, async (launch) => {
      if (!options.browserEndpoint) return chromium.launch(launch);
      return chromium.connect(await options.browserEndpoint(launch));
    });
    const page = await lane.page();
    await signin(() => page.goto(`${origin}/signin`));
    await signin(() => page.locator('[data-testid="signin-email"]').fill(user.email));
    await signin(() => page.locator('[data-testid="signin-password"]').fill(password));
    await signin(() => page.locator('[data-testid="signin-submit"]').click());
    await signin(() =>
      page.locator('[data-testid="shell-header"][data-hydrated="true"]').waitFor(),
    );
    assert.equal(new URL(page.url()).pathname, "/");
    const verifyIdentity = async () => {
      const read = async () => {
        options.signal.throwIfAborted();
        assert.ok(Date.now() < options.deadline);
        measurements.identityChecks++;
        const cookies = await ownedCookies(page.context(), origin);
        const response = await fetch(`${origin}/api/auth/get-session`, {
          headers: { cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; ") },
          redirect: "error",
          signal: AbortSignal.any([
            options.signal,
            AbortSignal.timeout(Math.max(1, Math.min(10000, options.deadline - Date.now()))),
          ]),
        });
        return {
          status: response.status,
          retryAfter: response.headers.get("retry-after") ?? response.headers.get("x-retry-after"),
          body: response.status === 200 ? await response.json() : null,
        };
      };
      let response = await read();
      if (response.status === 429) {
        const seconds = Number(response.retryAfter);
        assert.ok(response.retryAfter !== null && Number.isSafeInteger(seconds) && seconds > 0);
        assert.ok(seconds * 1000 < options.deadline - Date.now());
        await sleep(seconds * 1000, undefined, { signal: options.signal });
        response = await read();
      }
      assert.equal(response.status, 200);
      const session = z
        .object({
          session: z.object({ id: z.uuid(), userId: z.uuid() }),
          user: z.object({ id: z.uuid() }),
        })
        .parse(response.body);
      const verified = await pool.query<{ user_id: string; person_id: string }>(
        "SELECT s.user_id,u.person_id FROM candidate_auth_sessions s JOIN candidate_auth_users u ON u.id=s.user_id JOIN persons p ON p.id=u.person_id JOIN candidate_auth_oauth_access_tokens o ON o.user_id=u.id WHERE s.id=$1 AND o.token=$2 AND s.expires_at>now() AND o.expires_at>now() AND o.revoked IS NULL AND u.email_verified AND p.onboarded_at IS NOT NULL",
        [session.session.id, hashOAuthToken(token)],
      );
      assert.deepEqual(verified.rows, [{ user_id: user.id, person_id: user.person_id }]);
      assert.equal(session.session.userId, user.id);
      assert.equal(session.user.id, user.id);
    };
    await verifyIdentity();
    await options.afterSignin?.(page);
    const thread = world.owner.refs.get("thread");
    assert.ok(thread);
    const rows = async () =>
      (
        await pool.query<{
          id: string;
          thread_id: string;
          sender_person_id: string;
          body: string;
          origin: string;
        }>(
          "SELECT m.id,m.thread_id,m.sender_person_id,m.body,m.origin FROM messages m JOIN threads t ON t.id=m.thread_id JOIN thread_participants tp ON tp.thread_id=t.id AND tp.person_id=m.sender_person_id WHERE m.thread_id=$1 AND tp.role='candidate' ORDER BY m.created_at,m.id",
          [thread],
        )
      ).rows;
    const initial = new Set((await rows()).map((row) => row.id));
    const output = join(options.temporary, "upstream");
    await mkdir(output, { mode: 0o700 });
    resources.add(async () => {
      await rm(output, { recursive: true });
      assert.equal(existsSync(output), false);
    });
    const secrets = [
      ...world.owner.secrets(),
      world.owner.database.url,
      password,
      ...(options.secrets ?? []),
    ];
    const boundary = await openUiBoundary(page, {
      origin,
      thread,
      job: world.owner.refs.get("A"),
      candidacy: async () => {
        const owned = await pool.query<{ id: string }>(
          `SELECT c.id FROM candidacies c JOIN requisitions r ON r.id = c.requisition_id
           WHERE c.person_id = $1 AND c.organization_id = $2 AND r.job_id = $3`,
          [user.person_id, world.owner.refs.get("E1"), world.owner.refs.get("A")],
        );
        assert.ok(owned.rows.length <= 1);
        return owned.rows[0]?.id;
      },
      output,
      secrets,
      beforeCall: options.beforeCall,
    });
    resources.add(() => boundary.close());
    return {
      boundary: {
        ...boundary,
        prepare: async (...args: Parameters<typeof boundary.prepare>) => {
          await verifyIdentity();
          return boundary.prepare(...args);
        },
        execute: async (...args: Parameters<typeof boundary.execute>) => {
          await verifyIdentity();
          const result = await boundary.execute(...args);
          await verifyIdentity();
          return result;
        },
      },
      metadata: world.metadata,
      measurements,
      secrets,
      close,
      verifyIdentity,
      oracle: async (body: string) => {
        await verifyIdentity();
        assert.equal(owner.blocked, false);
        const added = (await rows()).filter((row) => !initial.has(row.id));
        try {
          assert.equal(added.length, 1);
          assert.deepEqual(
            added.map(({ id: _id, ...value }) => value),
            [
              {
                thread_id: thread,
                sender_person_id: user.person_id,
                body,
                origin: "human",
              },
            ],
          );
        } catch (error) {
          if (error instanceof assert.AssertionError)
            throw new UiPersistenceViolation("ui-message", { cause: error });
          throw error;
        }
        return { actor: "self" as const, thread: "conversation" as const, body, saved: 1 as const };
      },
      // Trusted test evidence only; callers never include generated identities in model input.
      identity: { person: user.person_id, thread, database: world.owner.database.url },
    };
  } catch (error) {
    if (!(await close()))
      throw new QualityCleanupFailure("UI session cleanup failed", { cause: error });
    throw error;
  }
}
