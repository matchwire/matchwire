# 0240 — Candidate surfaces live at the root and staff surfaces under /org: a shared path is split, an old URL is rescued by a permanent redirect, and the split merges in layers that are each true alone

Status: Accepted (2026-09-21)

## Context

One human can hold two sessions at once: a candidate session and a company
staff session (ADR-0098 keeps the two realms' credentials apart, never the
person). Before this decision the two realms shared URLs. The root path drew the
staff home when a staff session existed and the candidate home otherwise, and
the decisions list branched the same way. A candidate-side link therefore had
to carry an explicit realm marker in its query, or a person holding both
sessions landed on the employer face: from a candidate email, from the
candidate shell's own "home", from a bookmark. Each new candidate link was one
more place that could forget the marker, and a URL copied from one person to
another did not name the face the sender was looking at.

A path that answers two realms also cannot say which sign-in a signed-out
visitor needs, which settings modal a deep link opens when both realms have a
tab of the same name, or which shell an error face belongs to.

## Decision

**The path names the realm.** Candidate surfaces live at the root: the
candidate home is the root path, and the candidate's pages keep their
top-level paths. Company-staff surfaces live under `/org`: the staff home is
`/org` itself, and a staff page that had shared a path with a candidate page
takes a path under `/org`. A URL lands on one realm's face whoever opens it;
only the shell's explicit realm switch changes realm.

**A shared path is split, never branched.** When one path has served both
realms, the candidate keeps the path and the staff face moves under `/org`.
The candidate side is the one reached from outside (email, search, a link
someone pasted), so its paths are the ones that must not move.

**Every way home reads its realm's one constant.** Navigation, the lockup, a
shell's error face, the post-sign-in and post-onboarding landings, and the
settings deep link are all derived from one home constant per realm, so moving
a home is one edit and no way home can be left behind. A package that cannot
import the web app carries its own twin of the constant for notification
landings. A home matches navigation state by exact path: a home that is also a
prefix of other pages (as `/org` is) would otherwise light up on every page
below it.

**An old URL is rescued by a permanent redirect, with no sunset.** A URL that
has been sent in an email, stored in a bookmark or registered with a third
party keeps working. The redirect is answered by both the loader and the
action, so a stale form post is not a 405.

- A redirect whose destination depends on which sessions the visitor holds
  carries `Cache-Control: no-store`. A cached answer would replay one
  visitor-state's destination for another.
- A path that a later layer of the same change turns into a different face is
  redirected with 302 and `no-store`, never 301: a browser that remembered a
  permanent redirect would keep skipping the face that lands there.
- Everything else is a 301.

**The split merges in layers, in this order, and each layer is true on its
own** (`docs/design/README.md` §14 asks that the merge order be part of the
decision):

1. The staff page that occupied `/org` moves to its own path under `/org`, and
   `/org` becomes a temporary forward to it. Nothing else moves, so every
   existing link still lands where it did.
2. The staff home's read moves into a server module and the staff ways home
   fold into one constant and one settings-link helper. No URL changes.
3. The staff home opens at `/org` and the staff constant moves there, taking
   navigation, landings, settings deep links and notification landings with
   it. The root path still draws the staff home for a staff session, so old
   links keep working and nobody is worse off than before; the same face is
   reachable at two URLs until the next layer.
4. The root path becomes the candidate home whenever a candidate session
   exists. The old realm-marked root URL becomes a permanent redirect to the
   root, and a staff-only session opening the root is forwarded to `/org`.
   This layer is safe only after layer 3, because before it every staff way
   home still pointed at the root.
5. The post-sign-in return-path check stops accepting the root's settings deep
   link for staff, and the remaining realm-dependent defaults follow their
   realm's home.
6. The decisions list splits the same way: the candidate keeps the path, the
   staff list moves under `/org`, and the realm marker leaves notification
   landings and the agent-facing seat URLs.

The order puts every staff-side move before the corresponding candidate-side
reversal, so at no point does a staff link land on a candidate face.

This decision is about URLs. How the candidate's sign-in and new-account
landing behave is ADR-0161.

## Alternatives considered

- **Keep shared paths and pin the realm in the query.** This is what the
  realm marker was. It works only if every candidate-side link remembers the
  marker, the default (no marker) favours staff, and a copied URL still does
  not name a face. It was a standing source of defects, not a rule.
- **Move both homes off the root and make the root a dispatcher.** Symmetric,
  but it moves the candidate's paths — the ones in sent emails and search
  results — to buy symmetry nobody asked for, and the dispatcher is again a
  path that answers by session.
- **Give staff a separate host.** Cleanest separation, but it splits cookies,
  deployment and every self-hosted install's DNS for a problem a path prefix
  solves.
- **Redirect old URLs for a fixed period, then retire them.** A sent email
  does not expire. The redirects are a few lines each and cost nothing to
  keep.
- **Merge the split in one change.** The staff-side moves and the candidate-side
  reversal touch the same assertions in unit, integration and browser tests;
  one change would be too large to review as a whole, and the ordering above
  is what makes each smaller change safe to ship alone.

## Consequences

- A link names its face. Candidate-side code stops carrying a realm marker,
  and a new candidate link cannot forget one.
- `/org` is both the staff home and the prefix of the organization settings
  pages, so "is this path under `/org`" no longer means "is this a settings
  page"; navigation state and any similar check must treat the home as an
  exact path.
- The permanent redirects stay in the route table for good. Each one is pinned
  by a test for its status code, its destination and its cache header.
- A new staff page goes under `/org` or under an existing staff-only
  top-level path; a new page is never added to a path that answers by session.
