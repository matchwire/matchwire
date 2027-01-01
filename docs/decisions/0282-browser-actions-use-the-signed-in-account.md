# 0282 — Browser actions use the signed-in account

Status: Accepted (2027-01-01)

## Context

A candidate or staff member can approve an MCP connection in a browser.
That approval gives their AI access through MCP. It gives the AI no
control over the browser. Yet the same assistant may separately have
access to a browser where the person has signed in. The person needs to
know which permissions apply and how to end access.

## Decision

We attribute each action according to how it reaches matchwire. Only
an AI connected through MCP acts as the person's representative AI
([product canon §§2 and 5](../product-canon.md)). Its connection carries
the permissions that the person granted within their role (ADR-0175).
An action on the website uses the signed-in account and passes through
the usual checks for that account. A view-only grant on the connection
leaves the browser's permissions unchanged.

Consider a staff member granting permission to list a job publicly. On
the website, matchwire records the staff account and the UI as the
source. Over MCP, the record identifies the credential that authorized
the action (ADR-0080). The account alone cannot establish who operated
the browser. This example makes no claim about what other users see or
what every action records.

## Alternatives considered

We could label actions from browsers that identify themselves as
automated, or block personal actions in those browsers. An assistant
operating an ordinary browser might send no such signal. The absence
of a label would still give us no evidence that a person clicked.

## Consequences

Revoking an MCP connection leaves browser sessions intact. Signing out
ends that browser session and leaves the connection intact (ADR-0073).
The guides explain both steps because either alone can leave access
open. Neither reverses past actions.

Attribution grants no permission to automate the website. People remain
responsible for the actions they entrust to their AI. They accept the
terms of service and delete their accounts personally.
