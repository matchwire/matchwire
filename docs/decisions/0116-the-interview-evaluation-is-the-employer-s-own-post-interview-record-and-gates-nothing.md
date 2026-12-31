# 0116 — The interview evaluation is the employer's own post-interview record and gates no hiring decision

Status: Accepted (2026-07-19, revised 2026-12-28)

## Context

After an interview the company records its evaluation. The candidate
decides whether to continue. The two answers belong to different people
and can arrive in either order (ADR-0108).

## Decision

The company records Pass or Fail on the completed interview. A staff
member can do this directly or through their connected AI within that
member's permissions (ADR-0073, ADR-0080). The candidate records Continue
or Withdraw separately. Each party can write only its own answer.

A pass leaves the candidacy stage unchanged. It can trigger the disclosure
of materials under the candidate's settings (ADR-0159). A failure ends
the candidacy as `declined`. Withdrawal ends it as `withdrawn`. Each
terminal transition and its answer commit together.

## Alternatives considered

One result per job would conflate candidates. Even a single result per
candidacy would lose the distinction between successive interviews.
Each interview slot holds separate fields for the two answers.

## Consequences

The hiring team can record an offer or acceptance without first recording
a pass. On entry to `offered` or `accepted`, the transition writer records
a pass for each completed interview that still lacks a company result.
It preserves existing results. Conversion to employment requires the
`accepted` state (ADR-0066).
