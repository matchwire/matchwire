# A journey through the codebase

Mina tells Cedar she's interested in its Design job and adds a note.
Can staff read it before a chat opens? Yes. Should she send her interest
again if a notification fails after commit? No. Follow the two writes to
see why.

Start with Mina and Cedar from [How matching works](../../apps/docs/content/docs/en/matching.mdx).
You can follow the links and search for the quoted test phrases in a
checkout without a seed, credentials or a running service.

## Follow Mina's choice through either entrance

**Web.** Open `action` in [search-job.tsx](../../apps/web/app/routes/search-job.tsx).
`requireCandidateSession` supplies Mina's person ID. The route checks the job
ID and the form. Follow `_action=record-interest` with `kind=interested`.
The route trims the note, omits a blank one and rejects an overlong one
with HTTP 400. [expressInterest](../../apps/web/app/intent.server.ts) looks
up Mina's token and the posting's organization. The [route test](../../apps/web/app/routes/search-job.integration.test.ts)
for expressing interest with a note checks the trimmed note and card answer.

**MCP.** Mina's authorized AI calls `express_interest` with her
`actorPersonId`, the Design `jobId`, `direction=person_to_job`,
`kind=interested` and an optional note.

1. Follow `POST /mcp` to `authenticate` in [app.ts](../../apps/backend/src/app.ts).
   [resolveViewerContext](../../packages/mcp/src/auth.ts) resolves Mina's
   OAuth bearer token to her person, role and scopes. No credential means
   HTTP 401. See [“401 + WWW-Authenticate before any MCP handshake”](../../apps/backend/src/app.test.ts).
2. For a `tools/call` request, `missingToolScopes` uses
   [requiredScopeForToolName](../../packages/mcp/src/server.ts).
   [expressInterestTool](../../packages/mcp/src/interest-tools.ts) declares
   a write in the `intent` category. Without `intent:write`, the backend
   returns HTTP 403 with `insufficient_scope`. The [HTTP test](../../apps/backend/src/app.integration.test.ts)
   “a candidate token holding intent:read calling search” exercises this
   check with another tool.
3. `createMcpServer` registers the tools for the credential's role.
   [registerProductTool](../../packages/mcp/src/tool.ts) validates the input
   with `assertPairTokenRule`, checks scope again and compares `actorPersonId` with the bound person.
   Naming someone else gives a tool error, `persona_mismatch`.
   See [“an employer credential bound to a person hears persona_mismatch”](../../packages/mcp/src/credential-enforcement.integration.test.ts).
4. The input rule in [interest-tools.ts](../../packages/mcp/src/interest-tools.ts)
   requires the agent to omit `personToken` because Mina herself is the
   candidate. In `recordVerb`, `resolveActorAndPair`
   calls `assertRealmServesArm` to require the candidate role for this
   direction, then uses Mina's token for both actor and candidate.
   See [“a candidate realm keeps the candidate arm”](../../packages/mcp/src/credential-realm.integration.test.ts)
   and [“requires personToken exactly for job_to_person”](../../packages/mcp/src/interest-tools.integration.test.ts).

Both paths call [recordInterest](../../packages/db/src/interests.ts).
Web supplies Cedar's organization. MCP passes `null` for the candidate's
organization. The database reads Design and stamps the row with its owner,
Cedar, in both cases.

## Replay the two orders

Keep [interests.ts](../../packages/db/src/interests.ts) beside its
[integration tests](../../packages/db/src/interests.integration.test.ts).
Start each run with no interest events and no chat.

| Who acts first?                                                 | What can the other side see?                                                                                       | What makes interest mutual?                 |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| Cedar proposes Design to a matched Mina, without a message.     | Mina gets one `proposal_received` notice about Cedar.                                                              | Mina answers `interested` on Design.        |
| Mina finds Design in Search and sends `interested` with a note. | Staff with access to Design can read her interest and note in `listJobInterests`. No interest alert goes to staff. | Cedar proposes Design, recording `offered`. |

For Cedar's turn, follow `proposeJobs` into `proposeJobsInTx`.
`proposalPremiseJobIds` checks that staff have a connection to Mina. The
match supplies it in the first run and her interest supplies it in the
second. `proposeJobsInTx` calls `recordInterestCore` with `job_to_person` and
`offered`. Mina's `recordInterest` calls the same function.

Check “a lone proposal publishes ONE proposal_received” and the
[MCP test “express_interest with a note records it and settles the open card”](../../packages/mcp/src/interest-tools.integration.test.ts).
The latter reads the note back from both sides before mutual interest.

## Step through one transaction

In `recordInterestCore`, [lockInterestPair](../../packages/db/src/pair-lock.ts)
locks Mina and Cedar first. The next advisory lock covers Mina and Design.
Now try closing recruitment before Mina acts. The check inside the locks
refuses `interested` with `job_not_accepting` and writes nothing. Search
the [interest tests](../../packages/db/src/interests.integration.test.ts)
for “the recruitment gate”.

With recruitment open, the writer appends an event to `interests`.
[resolveInterestState](../../packages/schema/src/interest.ts) compares the
latest strong choice on each side. Mina's interest answers any open
match card via `answerMatchCard`, even from Search. No card is required.
Only a change from non-mutual to mutual adds a `mutual_interest` row to
`match_outcomes` with the two winning event IDs.

The [concurrency tests](../../packages/db/src/interests.integration.test.ts)
explain the two locks.

- “serializes concurrent interest from both sides” races the two sides on Design. The second
  writer sees the first event. Two events yield one outcome, one chat and
  two mutual notifications. A proposal notice can also precede them.
- “concurrent mutual completions on TWO jobs” starts with Mina already
  interested in Design and Research. Cedar's concurrent proposals complete
  both pairs. The company lock lets the second writer find the first chat.
  The test counts one chat with both topics.

### Where does the note go?

Follow [openThreadOnMutual](../../packages/db/src/interests.ts) and search
the [chat tests](../../packages/db/src/interests.integration.test.ts) for
these phrases.

| Test phrase                                                          | What happens                                                                                                                               |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| “a mutual completed on a pair whose selection record already stands” | An existing candidacy still allows a new chat with Mina and the staff member who proposed Design.                                          |
| “a mutual on a SECOND job”                                           | `switchThreadTopicCore` changes the topic of the open chat and preserves its history.                                                      |
| “a CLOSED room”                                                      | The old chat stays closed. A new one can open beside it.                                                                                   |
| “an unresolvable or self-identical employer counterpart”             | If a new chat would need a missing staff member or Mina herself as the other participant, the writer skips opening it. The outcome stands. |

Back in `recordInterestCore`, look for `winningNote`. In either order,
`postMessageCore` posts the note from the winning `interested` event as
Mina's own message in the new or existing chat. It adds no message alert.
Without a note, a new chat starts empty. See the [integration tests](../../packages/db/src/interests.integration.test.ts)
for an `interested` event with a note and mutual interest that changes an existing chat’s topic. The catch block shows a further
exception. A `MessagingRefusedError` skips the message while preserving
the interest. Other errors propagate.

### What does Cedar learn?

Still inside the transaction, [recordMaterialAutoOpens](../../packages/db/src/material-disclosure.ts)
receives the `match` milestone. Change one of Mina's settings at a time.

- [recordIdentityAutoOpen](../../packages/db/src/consent.ts) grants Cedar
  full profile access, including Mina's name, under the default `on_match`
  policy. A later stage waits. Mina's explicit withdrawal still stands.
  See [“the mutual transition writes the granted/full/consent row” and
  “a standing withdrawal is never passed over”](../../packages/db/src/disclosure-policy.integration.test.ts).
- [recordContactAutoOpens](../../packages/db/src/contact-share.ts) evaluates
  email and phone separately. Both default to scheduling. See
  [“returns all three subjects with defaults” and “on_match fires at the pair's mutual reach”](../../packages/db/src/contact-share.integration.test.ts).
- In `recordAutoOpensCore`, a new automatic grant requires full profile
  access, a deliverable file and a policy whose stage Mina has reached.
  Her withdrawal for that file blocks the grant. Each file that opens gets
  an `opened` receipt. Mina gets one `material_disclosure_opened` notice
  in this transaction even if two files open together. An error publishing
  that notice can still roll back the write. Compare
  [“the mutual transition (match) opens too” and “a pair BELOW whole-profile full”](../../packages/db/src/material-disclosure.integration.test.ts).
- [fileCompanyStageRequests](../../packages/db/src/material-requests.ts) runs
  last. Cedar has set no stage for the name or for contact details, so it
  files nothing. Give Cedar a stage and keep one of Mina's items closed:
  Mina gets a sharing request for that item, and nothing opens until she
  answers. See [“files one open request per item at its stage”](../../packages/db/src/material-disclosure.integration.test.ts).

## What survives a failed notification?

After commit, [recordInterest](../../packages/db/src/interests.ts) calls
`publishInterestNotifications`. On Cedar's path, `proposeJobsAfterCommit`
calls it for each mutual job and uses `publishProposalNotification` once
for the waiting jobs together. A mutual transition notifies Mina and the
staff member on the winning proposal. See
[“the mutual transition appends exactly one outcome”](../../packages/db/src/interests.integration.test.ts).

[publishNotificationsBestEffort](../../packages/db/src/notifications.ts)
reports a failed publication as `notificationsPublished: false`. The
Web action returns `ok`, `verb` and `mutual` for Mina's successful interest.
MCP returns her view of `state`, `mutual` and `notificationsPublished`.
A true flag can also mean there was nothing to send.

Read [“publish failure keeps the committed rows”](../../packages/db/src/interests.integration.test.ts).
This test calls `recordInterest` directly with a lone `offered` event.
Mina hasn't answered, so there is no mutual outcome yet.

| Attempt                                                                                                    | Result                                  | Interest rows | Delivery rows |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------: | ------------: |
| The in-app channel throws.                                                                                 | The publication transaction rolls back. |             1 |             0 |
| The test calls `publishInterestNotifications(t.db, context(), result.interest.id)` with a healthy channel. | `published`                             |             1 |             1 |
| The test repeats that call with the same event ID.                                                         | `deduplicated`                          |             1 |             1 |

The proposal key includes Cedar, Mina and the original event ID. In
`publishNotification`, look for `redispatch`. Deduplication prevents a
second delivery row. A channel can still receive the existing row again.
The test retries publication explicitly. Neither side repeats the original
choice, and this code makes no promise of an automatic retry.

## Run the database and MCP examples locally

Follow the [development prerequisites](README.md#prerequisites) and install
the workspace dependencies. Start Docker. Check that neither your shell nor
the `.env` that `just` loads sets `MW_TEST_DATABASE_URL`. If either sets it,
stop here. That override selects a different database.

Run this command from the repository root.

```bash
just test-int db mcp
```

[The runner](../../scripts/test-int.mjs) prints the target, starts the
disposable Compose `db-test` service and builds dependencies. Keep the
development database out of this exercise. A direct package `test:int`
can use it. The command above runs the database and MCP suites only.
The Web and backend tests linked above are separate reading examples.
