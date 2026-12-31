# 0279 — The product MCP server registers tools and prompts, and each other feature of the protocol has a recorded ruling

Status: Accepted (2026-12-26)

## Context

The product's MCP server registers tools on both entrances and prompts on the
candidate entrance. It uses no other feature that a server can choose to
offer. For most of those features no record said whether that was a choice.
A proposal to use one started from nothing, and the features nearest to the
canon — a form that the server shows a person, a screen inside the
conversation — were settled by default and not by a decision.

Three facts about the server constrain every ruling below.

- **A call finishes with nobody present.** The canon asks that a person's AI
  talks and acts "without the person being present", and that it can answer
  events without waiting for a person. A scheduled run and a run that an
  event started have no person to show anything to.
- **Every read is a tool.** A tool is served only on the realm that it
  declares (ADR-0171), and one registration wrapper checks scope, persona
  and seat on every call and marks the fields of a result that hold the
  other party's text (ADR-0073).
- **The HTTP entrances keep no session.** A server is built for one request
  (ADR-0014). It sends nothing outside the answer to that request, and a
  reply from the client to a question of the server would arrive at another
  server.

One sentence of an older record had also stopped being true. ADR-0171 said
that a candidate credential carries an employer organization. ADR-0073
removed that derivation. The sentence is corrected in ADR-0171 itself.

## Decision

**The server offers tools on both entrances and prompts on the candidate
entrance. Every other feature that a server can choose to offer has one
ruling in this record: decided in another record, or left unused with the
reason and with the condition that reopens the question.**

The record lists the features that a server chooses to offer in MCP
revisions 2025-11-25 and 2026-07-28 and in the official extensions of the
protocol. It does not list two things. The first is what the SDK answers as
the base of a revision, such as the handshake and `ping` of the older
revision and `server/discover` of the newer one: that follows the revision
that the server speaks (ADR-0014). The second is authorization itself
(ADR-0073, ADR-0098, ADR-0175). A capability that is in neither a revision
nor the list of official extensions, such as one vendor's draft capability,
gets its ruling here when it enters either list.

A condition below may name support in the AI clients that people use. The
record holds no list of clients and no client version, because such a list
stops being true without anyone changing the product.

**Elicitation and MCP Apps are not used to confirm a move or to take
consent.** The person chooses what their AI may do at OAuth authorization
and in the connection settings (product canon §5, ADR-0080). Using either
feature to ask for permission on each action would require a change to
that rule.

### Used, or decided in another record

1. **Tools, with titles, annotations, output schemas and structured
   results — used.** ADR-0073 decides the registry and the wrapper, ADR-0171
   the realm of each tool, and ADR-0204 keeps one tool for one move.
2. **Prompts — used on the candidate entrance, none on the company
   entrance.** ADR-0171 decides it.
3. **Server instructions and the server's name, version, website and
   icons — used.** The instructions are chosen by the realm that ADR-0170
   puts on the credential and, on the company entrance, by the seat of the
   staff member.
4. **The Events extension — decided in another record.** ADR-0204,
   decision 2, holds the decision and says how far it is built. It is the
   one signal that the server adds, and this record decides nothing about
   it.

### Left unused

5. **Resources, resource templates and resource links.** A resource would be
   a second way to content that a tool already returns, and it would have to
   repeat the realm gate, each check of the wrapper and the mark on the other
   party's text. A resource is also attached by a person or by the client,
   and the product's AI works with nobody present. The question reopens when
   a feature that the server adopts needs a resource as its carrier, and it
   is then ruled together with that feature.
6. **Completions.** No prompt argument has a set of values to suggest: the
   one argument that a prompt takes is free text. A name such as an
   occupation is resolved by a tool. The question reopens when a prompt
   takes an argument from a set that the server knows.
7. **Elicitation, as a form or as a link.** A call must finish with nobody
   present. What a call lacks is named by its typed refusal, and the AI asks
   the person in its own conversation and calls again. Confirmation and
   consent are ruled out above. The two acts that the canon keeps for the
   person, accepting the terms of service and deleting the account, happen
   on the person's own pages. On revision 2025-11-25 the HTTP entrances
   cannot complete the request: they keep no session, so the person's answer
   cannot reach the server that asked. The question reopens when a move needs
   input that only the person can give and that the AI cannot carry in the
   arguments.
8. **Progress and cancellation.** Work that outlasts a call is queued behind
   a stored record (ADR-0016): the call answers at once with the record, and
   a read returns its state. Reading a registered material into a profile
   works this way. A write commits in its transaction or does not, and the
   caller reads the state afterwards. The calls that ask a model inside the
   call are bounded by a time limit of seconds and answer a typed result
   when the limit passes. The embedding of a search query is bounded the same
   way: a search waits eight seconds on the embedding provider and answers
   the tool's typed result when the limit passes. The question reopens when
   a call is measured to outlast what a client waits for and its work cannot
   be queued behind a record.
9. **The Tasks extension.** The reason is the same. The record that the
   product stores is the handle of the work: it outlives the conversation,
   and the person sees the same state on their own pages. A task would be a
   second state for the same work. The question reopens on the same
   measurement as progress.
10. **Notifications of a changed list, `subscriptions/listen` and
    `listChanged`.** The list of tools is a function of the edition, the
    realm and the seat, and none of them changes within a request. A
    notification needs a stream that outlives a request, and the HTTP
    entrances offer none (ADR-0014). The server therefore declares
    `listChanged: false` for the lists it serves, on every transport. It has
    to say so, because the SDK sets the flag by itself when the first tool or
    prompt is registered. A client learns of a changed list by asking
    again, and on revision 2026-07-28 from the freshness hint on the list
    result. The signal for what happens in the product is the Events
    extension (ADR-0204). The question reopens with ADR-0014.
11. **Pagination of `tools/list` and `prompts/list`.** A model needs the
    whole list to choose a tool, and a client must follow every cursor, so
    pages save nothing that a model pays for and add requests. The size of
    the list is reduced where it arises, in the definitions of the tools. A
    tool that returns a list of the product's records keeps its own cursor
    in its own result. The question reopens when a client that people use
    refuses a list answer for its size.
12. **MCP Apps.** A person meets the product in two places: their AI, which
    speaks to them in its own words, and their own pages, which carry every
    decision (ADR-0204, decision 5). A screen inside the conversation would
    be a third place to design, to translate and to keep in step with the
    other two, and it shows nothing in a run with nobody present.
    Confirmation and consent are ruled out above. The question reopens when
    a run on real clients shows a choice that people cannot complete
    through their AI's words and their own pages.
13. **Skills over MCP.** The routine of a first visit and of a return visit
    is taught in the server instructions and in the prompts, which a client
    reads on every revision. A skill reaches only a client that has the
    extension, so the instructions would stay, and the skill would be a
    second copy of the same text to keep true. The question reopens when a
    client that people use stops reading instructions, or when the routine
    no longer fits in them.
14. **Server Cards.** A card is a public document that tells a client where
    a server is and which revisions it speaks before the client connects. A
    person takes the address from the product's own connection guide, the
    client finds the authorization server through the OAuth metadata that
    the entrances already publish (ADR-0175), and the server's name and
    version are in the answer of the connection itself. A card would be a
    second statement of the same facts to keep true. The question reopens
    when a client that people use, or a directory that the product wants to
    be listed in, needs the card to connect or to list the server.
15. **The OAuth Client Credentials extension.** A connection belongs to a
    person who signed in and consented: the canon determines authority at
    the consent screen and in the connection settings. Access without a
    person's sign-in at the client is the bearer key that ADR-0175 keeps as
    lane B. The question reopens with ADR-0175.
16. **The Enterprise-Managed Authorization extension.** It connects a person
    without the consent screen. The canon determines authority at that
    screen and says that an administrator "has no separate role in granting
    its scope". A ruling that wanted the extension would have to change that
    sentence first.
17. **Sampling, roots and logging.** Revision 2026-07-28 deprecates all
    three. The server asks no client for a completion or for a directory,
    and it records a failure on its own side (ADR-0266).

## Alternatives considered

- **A revision of ADR-0014.** That record decides the SDK and the
  transports, and it is revised when the server moves to another SDK line.
  The rulings here do not depend on the transport alone, and two unrelated
  revisions of one record would be hard to read apart.
- **One record for each feature.** Each would restate the same three facts
  of the Context, and the rulings depend on each other through the revision
  that the server speaks.
- **A table of features in the package README and no record.** A README says
  what the package does. Why a feature is left out is a decision, and the
  next proposal needs the reason and the condition that reopens it.
- **Mark elicitation, tasks, MCP Apps and skills as open studies.** A study
  without an owner does not happen. Each ruling follows from what the
  product already is, and each names the condition that reopens it.
- **Adopt elicitation for missing input once the server speaks revision
  2026-07-28.** A call that stops to ask a person cannot finish in a
  scheduled run or in a run that an event started, and those runs are what
  the canon asks for.
- **Adopt MCP Apps for a choice such as an interview slot.** The records
  name two places where a person meets the product and no third. A decision
  to build screens inside the conversation is a product decision about a
  new place, and it starts from a measured failure of the two.
- **A table of which AI client supports which feature.** Support changes
  from week to week and the sources disagree with each other. A record has
  to stay true without being read again, so the rulings state conditions.
- **Leave `listChanged` out of the capabilities instead of declaring it
  `false`.** Both mean the same to a client, but the SDK fills a missing flag
  with `true`.

## Consequences

- A proposal to use one of these features starts from its ruling: it shows
  that the condition is met, or it argues against the reason.
- The server keeps one way to content, the tools, and one place for a
  person's decisions outside the conversation, the person's own pages.
- The server promises no notice of a changed list. A client that keeps a
  list has to ask for it again.
- A person whose AI client can show a form or a screen inside the
  conversation gets none from this server. Their AI asks in its own words.
- When a feature enters a revision or the list of official extensions, this
  record gains its ruling in place.
