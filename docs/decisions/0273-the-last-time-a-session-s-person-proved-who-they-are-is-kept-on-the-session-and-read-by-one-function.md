# 0273 — The last time a session's person proved who they are is kept on the session and read by one function

Status: Accepted (2026-12-13)

## Context

A signed-in person is asked for the password again before the sensitive
operations on their own account: starting or redoing two-factor registration,
turning two-factor off, reissuing backup codes, changing the password. The
question was asked every time, also seconds after the person had signed in
with that same password. To leave the question out when it adds nothing, the
server has to know how long ago the person last proved who they are, and
every face has to read that the same way. A rule written face by face would
let the lengths and the conditions drift apart, until nobody could say which
operation is guarded by what.

The auth library has a notion of a fresh session, but its clock is the time
the session was created. A password accepted later does not move it, it is one
number for the whole realm, and it decided who may register a passkey until
decision 10 took that over. Making the session new again to move that clock is
worse: the library replaces the session on two-factor activation and on
turning two-factor off, where nothing about the person is proven, and every
replacement ends the access token of an MCP connection made through the old
session (ADR-0175).

## Decision

**1. Each session row keeps one time: when its person last proved who they
are.** Both realms' session tables (ADR-0098) carry it. It is kept per
session, so a sign-in on another device says nothing about this one. The time
alone is kept, not the method of the sign-in; a method can be added beside it
later.

**2. Three kinds of event set the time to now.**

- A session made by a sign-in, whatever the method: password, mailed link,
  social provider, passkey, the organization's identity provider, and the
  completion of the second step.
- A password typed after the sign-in and accepted, at every place that checks
  one.
- A password change, the change of an initial password included. The library
  makes a new session there, which starts at now like a sign-in.

**3. Nothing else moves it.** The extension of a candidate session's expiry by
activity does not. The code that activates two-factor does not: it proves that
the channel is alive, not who the person is (design ruling D-018). The
replacement of a session on two-factor activation and on turning two-factor
off does not either: the new row keeps the time of the row it replaces, an
empty one included. An operation that was let through without the password
does not, so the length below never stretches.

**4. The server decides the time; a client cannot write it.** The session
field is declared to the library as one the client never supplies, the
endpoint that edits a session is closed in both realms (ADR-0098), and the
time is written in two places only: the session-create hook of each realm and
the one function that marks a session verified, which writes through the
library's adapter. That function marks the session the password was checked
for, or the session the library's own answer put in its place; which of the
two is stated by the caller and never read from what a request carries, since
a client chooses every header of a request. The field declares no default value. The library writes a
declared default over the value a replacement carries, which would turn every
replacement into a verification.

**5. One function answers "recent?".** It takes a session and a length and
returns true only while less than the length has passed since the time. A
session with no time, or with a time that cannot be read, is not recent: such
a person is asked, as before. A face or an action calls this function and
never compares the time itself. The length is one constant per realm, kept
beside the function, and both are fifteen minutes.

**6. The column may be empty, and the database supplies no default.** A row
written by code that does not know the column has no time and reads as not
recent. The rows that existed when the column was added got their creation
time from the migration. For most rows that is a sign-in or a password change.
For a row that two-factor activation or turning two-factor off had put in
place of another, it is the time of that replacement, the nearest time such a
row can give.

**7. A failed write of the time never fails the operation the password
allowed.** That operation has already happened and its answer may carry the
new session's cookie, which must reach the browser. The failure is written to
stderr as one record (ADR-0247) and the time stays old, so the person is
asked once more.

**8. One operation leaves the password question out: the start of two-factor
registration by a person who has none yet.** A password holder whose session
is recent by decision 5 starts registration without typing the password
again. "Has none yet" means that the account's two-factor is off and that it
holds no confirmed registration row; whether a registration row is confirmed
cannot tell on its own, because the candidate realm's row stays unconfirmed
after activation. Everything else asks even when the session is recent:
redoing a registration, turning two-factor off, reissuing backup codes and
changing the password. Deleting a candidate's phone number while two-factor is
on turns two-factor off too, since the number is the channel its codes go to,
and asks the same. Starting a registration over replaces the backup codes
a person holds, so the password stays the guard for a person who has any. A
password that is sent is always checked, recent or not, so what a person
types is never silently ignored. A person who holds no password is treated as
before: a candidate starts without being asked, a staff member is refused.
Since no password that staff member types would pass, no face of the staff
start draws the field for them: the face says in one sentence that the start
needs a password the account does not have. A
candidate whose two-factor is on cannot start at all, whether or not they hold
a password and whether or not one is sent: the start is refused before any row
is written. A face asks the same rule whether to draw the password field, and a
face drawn while the session was recent that sends after it is not is refused
under that field, never let through. In the staff realm the start and redoing a
registration are one operation with one entry; the rule, read from the
session, tells them apart, never the face that sent.

**9. The steps after the start answer only the session that passed it, for
thirty minutes from the start.** The start is the one place where the
password, a recent session or the absence of a password is checked, so the
steps that follow it rest on it. In the candidate realm those steps are the
number sent for the code, a resend of the code and the activation, and the
library's activation turns two-factor on for any signed-in session without
reading the registration row. The start therefore leaves a pass bound to its
session and to the registration row it wrote, and the pass ends thirty
minutes later. A step from any other session, after the thirty minutes, or
after another session started again and replaced the row, is refused before
it sends or writes anything, and the person sees the start face again. One
function reads the pass. The registration row alone cannot be the proof: it
belongs to the account rather than to a session, and it stays when a start is
left, so another device and an abandoned start would both pass. The thirty
minutes are the length of the staff setup seal, which holds the first code's
ten minutes and its resends; the fifteen minutes of decision 5 would cut off a
person who started at the end of their recent window. A session that started and then left the registration keeps
its pass for the rest of the thirty minutes: it passed the start itself. The
sign-in challenge reaches the same library calls, and the library prefers a
signed-in session over the pending challenge, so the challenge refuses a
request that carries a signed-in session; the sign-in page never shows a
challenge to a signed-in person. In the staff realm the same holds without a
pass: the activation itself needs the secret that only the start's answer
shows.

**10. A candidate adds a passkey only from a recent session.** Both endpoints
of a candidate's passkey registration, the one that starts it and the one that
completes it, let a session through only while it is recent by decision 5,
with the candidate realm's length. The realm's one step ahead of the library
refuses any other session before the library sees the request, with a code of
the product's own, and the step runs for the server's calls as well as for
requests from a browser. The library's own line by the age of the session is
turned off in the candidate realm, because it could only count from the
session's creation: a person who signed in two days ago and typed the password
a moment ago would still be refused. No other endpoint that reads that age is
open. A password holder whose session is no longer recent types the current
password in the passkey section, and an accepted password sets the time by
decision 2, so the registration that follows is let through. A person with no
password is asked to sign in again. Registering a passkey does not set the
time: it shows that the device holds an authenticator, not who the person is.
The staff realm's passkey registration is unchanged; its sessions end after
twelve hours.

## Alternatives considered

- **The library's fresh-session age.** Rejected for the reasons in the
  context: its clock is the creation time, one number serves every operation
  of the realm, and a password accepted later cannot move it. Set to fifteen
  minutes it would refuse a passkey registration to a person who typed the
  password a moment ago in a session made earlier; the candidate realm turns it
  off instead and holds passkey registration to decision 10.
- **Replacing the session whenever the person proves who they are.** Rejected.
  It would count replacements that prove nothing, and each one ends an MCP
  connection's access token.
- **A column that must hold a value, filled by a database default.** Rejected.
  Between the migration and the start of the code that knows the column,
  sign-ins made by the older code write no value and would fail on a column
  that requires one. A database default of the current time would mix the
  database's clock with the application's and would hide a hook that stopped
  running. An empty value read as "not recent" costs one extra question and
  nothing else.
- **A longer length, or the whole signed-in time.** Rejected by the maintainer
  in favour of fifteen minutes that do not stretch. NIST SP 800-63B-4 asks for
  reauthentication after at most an hour of inactivity at AAL2; GitHub's
  equivalent mode lasts two hours and extends with each sensitive action.
- **Keeping the sign-in method beside the time and weighing it.** Not taken:
  no operation distinguishes methods yet, and the column can be added without
  changing the time's meaning.
- **A record of each time the question was left out.** Not taken: the
  operations that ask for the password keep no audit record today either, and
  the maintainer decided against starting one here.

## Consequences

- An operation that wants to leave the password question out calls the one
  function with its realm's length. Which operations may do so is a product
  decision made per operation and recorded in decision 8; an operation not
  named there asks as before.
- A new step after the start of registration asks the pass function before
  it sends or writes anything; a step that forgets it reopens the way around
  the start.
- Every face of the start of registration, in both realms, draws the password
  field only when the start asks for it, and learns that from the same
  function the start's write reads, so the face and the server cannot
  disagree about who is asked. The one exception is a staff member who holds
  no password: the function still answers that the start asks, the server
  still refuses, and the face draws no start at all but a sentence saying
  why, read from whether the person holds a password.
- In the candidate realm the library's fresh-session age is off, and passkey
  registration follows the one function (decision 10). A newer version of the
  library that adds an endpoint reading that age opens it without the line; an
  endpoint that is opened over HTTP is checked for it. The staff realm keeps
  the library's age, which its twelve-hour sessions never reach.
- A new place that checks a password after sign-in calls the marking function
  when the password is accepted. A place that forgets leaves the time old,
  which asks the person again and opens nothing.
- A newer version of the auth library has to keep three behaviours: the
  session-create hook sees the value carried over from a replaced session, an
  empty carried value can be told apart from no carried value, and the
  adapter's session update writes a field the client cannot supply. The
  integration tests run all three in both realms.
