# 0027 — IaC / OSS separation: public templates, private infra repo

Status: Moved (2026-06-27)

The private infrastructure repository (`matchwire-infra`) records this
boundary in ADR-0003. Core ships [self-hosting configuration](../../docker/README.md).
The managed service keeps its deployment settings and state private.
