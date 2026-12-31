# Model providers' use of data

This record supports Article 6(2) of the privacy policy. It covers training,
retention and zero data retention (ZDR) for the model providers that receive
data. It changes neither contracts nor implementation. Recheck the record
under §6 when its assumptions change.

**The reviewer retrieved the provider sources on 2026-08-29.** Section 7 describes retrieval.
The findings below reflect that review.

## 1. Purpose and legal basis

The August review used a draft of Article 6(2). On 2026-12-30, we compared
this record's summary of the draft with Article 6(2) of the
[published privacy policy](https://matchwire.ai/ja/legal/privacy) as revised
that day. The Japanese text reads as follows.

> AIモデルを提供する委託先については、送信したデータがAIモデルの学習に利用されないことを確認しています。

In English, “We have confirmed that the data we send to contractors who
provide AI models is not used to train AI models.” This matches the
draft summary. The December comparison covered only the policy wording.
The provider findings still reflect the August review.

Japan's Personal Information Protection Commission issued a
[notice on generative AI services](https://www.ppc.go.jp/news/careful_information/230602_AI_utilize_alert/)
on June 2, 2023. [Attachment 1](https://www.ppc.go.jp/files/pdf/230602_alert_generative_AI_service.pdf),
(1) item 2, cautions businesses handling personal information. In English
summary, a business that enters personal data in a prompt without prior
consent may violate the Act on the Protection of Personal Information if
the provider processes the data for purposes beyond generating the response.
The business should sufficiently verify, among other things, that the provider
does not use the data for machine learning. This record documents that check.

## 2. Provider inventory

Search every workspace `package.json` for AI provider SDKs and inspect each
call site. The 2026-08-29 search found two providers. The reviewer checked
`DEFAULT_MODEL_IDS` again on 2026-12-16.

| Provider  | Dependency and call site                                                                                                                                                           | Data                                                   |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Anthropic | `@ai-sdk/anthropic` in `packages/agent/package.json`, `modelFor(role)` in `packages/agent/src/model.ts` (ADR-0018). Defaults were `claude-haiku-4-5-20251001` and `claude-opus-5`. | Prompts and outputs for all roles (fast and reasoning) |
| OpenAI    | `@ai-sdk/openai` in `packages/rag/package.json`, `packages/rag/src/embed.ts` (`text-embedding-3-large`, `/v1/embeddings`)                                                          | Candidate and job text for embedding                   |

The search found no other SDKs such as `@google/*`, `cohere-ai` or `@mistralai/*`.
In `packages/rag/src/tei.ts`, `teiEmbeddingModel` uses `createOpenAI` as a
compatible client for the internal `TEI_URL` (ADR-0024). Self-hosted TEI sends
no embedding data to OpenAI or any third party. Observability providers
such as Langfuse fall outside this inventory. See the Trace retention
section of [the runbook](llm-ops-runbook.md).

## 3. Evidence by provider

### 3-A. Anthropic

The service uses an Anthropic Console organization key under commercial terms.

#### (a) Training

[Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms),
effective June 17, 2025, section B (Customer Content)

> Anthropic may not train models on Customer Content from Services.

[Privacy Center on commercial model training](https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training)

> By default, we will not use your inputs or outputs from our commercial
> products (e.g. Claude for Work, Anthropic API, Claude Gov, etc.) to train
> our models.

The exception covers feedback and other affirmative permission.
This integration makes ordinary API calls with no feedback submission.

> If you explicitly report feedback or bugs to us (e.g. via our thumbs
> up/down feedback button), or otherwise choose to allow us to use your
> data, then we may use your chats and coding sessions to train our models.

[API and data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)
also addresses retained data.

> Retained data is never used for model training without your express
> permission.

#### (b) Duration and purpose of retention

[Privacy Center on organization data](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data),
updated July 1, 2026, Standard Retention Timeframe

> For Anthropic API users, we automatically delete inputs and outputs on our
> backend within 30 days of receipt or generation, except:
> When you use a service with longer retention under your control (e.g. Files API)
> When you and we have agreed otherwise (e.g. zero data retention agreement)
> If we need to retain them for longer to enforce our Usage Policy (UP)
> In compliance with the law

The Usage Policy Violations section gives the flagged-content exception.

> We retain inputs and outputs for up to 2 years and trust and safety
> classification scores for up to 7 years if your chat is flagged by our
> automated trust and safety systems as violating our Usage Policy.

The default is automatic deletion within 30 days. The stated purposes include
service delivery, policy enforcement and legal compliance.

#### (c) ZDR availability

[API and data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)
requires an arrangement through sales.

> Under a ZDR arrangement, Anthropic does not store customer prompts or
> responses at rest after the API response is returned. To request ZDR for
> your organization, contact the Anthropic sales team.

The model-specific requirements exclude two Covered Models.

> Claude Fable 5 and Claude Mythos 5 are designated Covered Models (see the
> Covered Models support article) and require 30-day data retention; ZDR is
> therefore not available for either model.

Neither default in §2 is one of those models. Recheck when defaults change.
The section on retention regardless of arrangement preserves exceptions.

> Even with ZDR or HIPAA arrangements in place, Anthropic may retain data
> where required by law or where it has been flagged by Anthropic's automated
> trust and safety systems. As a result, if a chat or session is flagged,
> Anthropic may retain inputs and outputs for up to 2 years.

#### (d) Additional agreements

No further procedure is needed under the recommendation in §4. The default
terms cover training. Section C (Data Privacy) of the Commercial Terms
incorporates the DPA without separate execution.

> Data submitted through the Services will be processed in accordance with
> the Anthropic Data Processing Addendum ("DPA"), which is incorporated into
> these Terms by reference.

The [DPA](https://www.anthropic.com/legal/data-processing-addendum),
effective February 24, 2025, section H.1.b, addresses deletion at termination.

> delete all copies of Customer Data (including Customer Personal Data)
> processed by Anthropic or any Subprocessors, except to the extent (i)
> Applicable Data Protection Laws or other applicable legal or regulatory
> requirements requires storage of the Customer Data, (ii) retention of the
> Customer Data by Anthropic is necessary to resolve a dispute between the
> parties, or (iii) retention of the Customer Data is necessary to combat
> harmful use of the Services.

Choosing ZDR would require the sales request in §3-A(c).

### 3-B. OpenAI

Business API use falls under the [OpenAI Services Agreement](https://openai.com/policies/business-terms/)
(formerly Business Terms). Its opening states the scope.

> This OpenAI Services Agreement only applies to use of OpenAI's APIs, ChatGPT
> Enterprise, ChatGPT Business, ChatGPT for Clinicians, and other services for
> customers who are businesses and developers, and does not apply to OpenAI
> services used by consumers or individuals unless specified above.

#### (a) Training

The agreement was updated December 1, 2025 and took effect January 1, 2026.
Section 4.2 covers OpenAI's obligations.

> OpenAI will only use Customer Content as necessary to provide Customer
> with the Services, comply with applicable law, enforce the OpenAI
> Policies, and prevent abuse. OpenAI will not use Customer Content to
> develop or improve the Services, unless Customer explicitly agrees to
> such use.

[Data controls in the OpenAI platform](https://developers.openai.com/api/docs/guides/your-data)
lists **No** in the training column for `/v1/embeddings`.

> Your data is your data. As of March 1, 2023, data sent to the OpenAI API
> is not used to train or improve OpenAI models (unless you explicitly opt
> in to share data with us).

#### (b) Duration and purpose of retention

The same guide describes retention for abuse monitoring.

> By default, abuse monitoring logs are generated for all API feature usage
> and retained for up to 30 days, unless longer retention is required by law,
> or is reasonably necessary to protect our services or any third party from
> harm.

The `/v1/embeddings` row lists **30 days** for abuse monitoring and **None**
for application state. Only abuse monitoring logs retain input text, normally
for up to 30 days, subject to the exceptions above.

#### (c) ZDR availability

The same row lists **Yes** for ZDR eligibility. The guide requires prior approval.

> Eligible customers may have their customer content excluded from these
> abuse monitoring logs, subject to the limitations below, by getting
> approved for the Zero Data Retention or Modified Abuse Monitoring controls.
> Currently, these controls are subject to prior approval by OpenAI and
> acceptance of additional requirements.

#### (d) Additional agreements

Under §4 no further procedure is needed. Unless the customer opts in,
the default terms cover training. Section 5.3 (Privacy) incorporates
the DPA without separate execution.

> If Customer uses the Services to process Personal Data, OpenAI and
> Customer will comply with the DPA, which is incorporated by this
> reference into the Agreement.

The [DPA](https://openai.com/policies/data-processing-addendum/), updated
December 1, 2025 and effective January 1, 2026, section 2.11, covers return
or deletion on termination (excerpt).

> Following expiry or termination of the Agreement, OpenAI will, at
> Customer's instruction, return or delete Customer Data, and existing
> copies unless retention of Customer Data is required under applicable
> laws […]

Choosing ZDR would require the prior approval in §3-B(c).

## 4. Recommendation on ZDR

**Defer ZDR for both providers.** The maintainer makes the final contractual
decision. The review required no further contract procedure or follow-up issue.

1. Both providers' default terms support the training promise in Article 6(2).
2. The policy makes no zero-retention promise. The Commission asks businesses
   to check machine learning use among other things. Default retention is
   limited to 30 days for Anthropic and up to 30 days of abuse monitoring
   logs for OpenAI, with the exceptions in §3.
3. Sales arrangements and prior approval would add work without a current benefit.
4. Anthropic ZDR would exclude Claude Fable 5 and Claude Mythos 5, limiting
   future substitutions in the centralized mapping of roles to models (ADR-0018).
5. Anthropic can retain flagged data or data required by law even under ZDR.

Reconsider if data types change (for example, to include special care-required
personal information), customers or regulators require zero retention, or a
provider weakens its training restrictions.

## 5. Consistency with Article 6(2)

Both providers identified on 2026-08-29 meet the criterion. Each has primary
evidence against training on submitted data, a retrieval date and triggers
for review. Retention alone affects §4 without contradicting Article 6(2).

| Provider  | Training evidence                                    | Retention subject to §3 exceptions                                                | Finding    |
| --------- | ---------------------------------------------------- | --------------------------------------------------------------------------------- | ---------- |
| Anthropic | §3-A(a), section B, Privacy Center and platform docs | Automatic deletion within 30 days, up to two years for flagged inputs and outputs | Consistent |
| OpenAI    | §3-B(a), section 4.2 and embeddings table            | Abuse monitoring logs only, up to 30 days by default                              | Consistent |

Record any inconsistency here and notify the people responsible for the
site's privacy policy. They decide whether to revise its wording.

## 6. When to recheck

The provider sources date from 2026-08-29. Update this record when a premise changes.

1. Repeat §2 for a new provider SDK. Revisit every section if the inventory changes.
2. During the monthly Threshold review cycle in the runbook, open every
   URL in §3 and verify that the passages still exist and match.
3. Repeat the full inventory and collect all quotes annually even without
   other triggers. Update retrieval dates.
4. Reassess Covered Models and §4 item 4 on changes to `DEFAULT_MODEL_IDS`
   in `packages/agent/src/model.ts` or deployed `MW_MODEL_<ROLE>` values.
5. After each subsequent revision of the privacy policy, compare
   Article 6(2) with the text in §1 and record the date and result.
6. Reassess the OpenAI row if TEI becomes standard or goes away (ADR-0024).

## 7. Retrieval notes

On 2026-08-29, automated fetches and curl received HTTP 403 on `openai.com/policies/*`.
The reviewer used a browser and obtained every source. The old Business Terms
URL resolved to the December 1, 2025 Services Agreement. Section numbers
refer to that agreement. Block quotes in §3 reproduce the English originals.
The surrounding text summarizes them and identifies table values.

At 2026-12-30T10:50:22Z, we used curl to fetch the
[Japanese privacy policy](https://matchwire.ai/ja/legal/privacy) with an
HTTP GET. The server returned HTTP 200. We parsed the HTML with jsdom and
read the revision date next to `改定日` (2026-12-30). The second paragraph
under `第6条（委託）`, excluding the number `2.`, matched the Japanese
quotation in §1 exactly. We compared its meaning with the August draft
summary. We did not review the provider terms again.

The SHA-256 digest identifies only the HTML response body we captured
at that time (`6d56b27e1de0f19ed17321252cb38125051bcc7aa80c0d9750d4c4ff80c78106`).
