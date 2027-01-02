# Recover from the GitHub limit

Use this procedure after you have stopped the watches as `agent-runtime` §When
GitHub refuses more requests says. It tells you when to read GitHub again and
in which order to start the watches.

In a stack of pull requests (PRs), the **representative** is the watch on the
lowest open PR that you own. It reads the whole stack. The other watches are
**followers**, and each reads only its own PR. The watch on a PR outside a
stack is also a representative.

## Before you read GitHub again

Wait until each stopped watch has exited. A request that was already sent may
finish. If you have lost track of a watch, first find out whether it is still
running, because it would go on using the limit.

Keep these facts in the continuation context:

- which connection it is, if you know
- the PRs that you own, their watches and which watch is the representative
- the times that the watch printed
- a number for this recovery, new each time

## When can you try again?

Read GitHub once, for the representative's PR, at the time that the watch
printed as `retryAt`. The watch has already chosen that time from the wait that
GitHub requested and, where it applies, the reset of the limit. If you stopped
several representatives on one connection, choose one of them, because one read
shows whether GitHub accepts requests again.

Do not read earlier. GitHub would refuse, and it may block a client that keeps
sending requests. Do not read `/rate_limit` separately. That would be one more
request, and the watch has printed the time if GitHub gave one.

Wait for that time with the means that your runtime allows, and put the number
of the recovery in the message that will wake you.

- If the watch printed no usable time, keep the watches stopped until someone
  finds the cause or tells you to recover.
- If your runtime cannot wake you, leave the recovery open while a person
  attends the run. Do not use a timer, a scheduler or repeated reads instead.
  They use up turns and requests without bringing the reset closer.
- On a stop, discard the number. Ignore a wake message whose number is not the
  current one, because it belongs to a recovery that is over.

## How do you restart?

1. Before you read GitHub, check whether each watch that you own has exited,
   including a representative that you lost track of.
2. Make the one read described above.
3. If it succeeds, read again which PRs the stack contains and the head and
   base of each. Confirm that you still own them and that the number of the
   recovery is still the current one.
4. Start the representative before the followers, because only the
   representative can report on the whole stack. Do not start a watch on a PR
   that you no longer own, because its new owner watches it. Do not start any
   watch while an old one may still be running. The old watch would go on using
   the limit, and two watches would report the same PR.

If GitHub refuses a read in step 2 or 3 because of the limit, record the new
times, wait until the process that made the read has exited and keep the other
watches stopped. After any other failure, keep them stopped until you know the
cause.

## What do you report?

When you report the recovery, say separately whether the watches stopped and
restarted correctly and whether the wake arrived without a person. A test with
local processes can show only the order of the steps.
