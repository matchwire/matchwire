# Translation glossary

Keep meaning, strength and actors consistent across `en`, `ja`, `zh-Hans`
and `zh-Hant`. Inflect naturally for the screen and action. Existing English
and Japanese decisions on a specific screen take precedence. The glossary
alone does not justify rewriting copy.

## Canonical terms

| Concept              | Meaning                                                                                                                                                                  | en                                    | ja                             | zh-Hans                    | zh-Hant (Taiwan)                   | Avoid                                                                                                            | Example key                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- | ------------------------------ | -------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| candidate            | Person seeking work                                                                                                                                                      | Candidate                             | 候補者                         | 候选人                     | 候選人                             | Assuming everyone has applied                                                                                    | `candidates:discover.title`                |
| company              | Hiring organization                                                                                                                                                      | Company                               | 会社                           | 公司                       | 公司                               | Always substituting employer                                                                                     | `company:page.title`                       |
| job posting          | Listing staff edit and publish                                                                                                                                           | Job posting                           | 求人                           | 职位                       | 職缺                               | Requisition or posting content                                                                                   | `jobs:list.title`                          |
| profile              | Candidate information on matchwire                                                                                                                                       | Profile                               | プロフィール                   | 个人资料                   | 個人資料                           | Résumé or CV                                                                                                     | `profile:editor.section.work`              |
| résumé/CV            | Work history document used for import                                                                                                                                    | Résumé / CV                           | 履歴書                         | 简历                       | 履歷                               | Profile                                                                                                          | `profile:import.dropzoneHint`              |
| agent                | AI a candidate or staff member connects via MCP                                                                                                                          | Agent                                 | 代理人AI                       | 代理人                     | 代理人                             | A matchwire feature, human staff or bot                                                                          | `common:og.title`                          |
| AI coordinator       | Built-in automation. In descriptions, say what matchwire does.                                                                                                           | AI coordinator                        | AIコーディネーター             | AI协调员                   | AI協調員                           | Coordinator alone, your AI, a member of staff                                                                    | `settings:tabs.coordinator`                |
| conversation         | One chat per candidate and company, with jobs as topics                                                                                                                  | Chat                                  | チャット                       | 聊天                       | 聊天                               | Chat per job, message, generic thread or login session                                                           | `interestRoom:thread.sys.mutualOpened`     |
| lightweight interest | Candidate's private mark                                                                                                                                                 | Save / Saved                          | 気になる                       | 收藏                       | 收藏                               | Company action, entering selection, strong intent or visible interest (興味あり, 感兴趣, 有興趣)                 | `search:job.save`                          |
| application          | Candidate tells the company they are interested                                                                                                                          | Application                           | 応募                           | 应聘                       | 應徵                               | Selection without mutual interest or a separate company process                                                  | `jobs:editor.materials.stage.application`  |
| screening            | Early or document review after selection starts                                                                                                                          | Screening                             | 選考                           | 筛选                       | 甄選                               | Interview                                                                                                        | `pipeline:candidacyState.screening_passed` |
| interview            | Candidate and company meet                                                                                                                                               | Interview                             | 面接                           | 面试                       | 面試                               | Screening                                                                                                        | `pipeline:candidacyState.interviewing`     |
| hiring decision      | Company has decided to hire, employment still pending                                                                                                                    | Accepted                              | 決定                           | 录用决定                   | 錄用決定                           | Completed hire                                                                                                   | `pipeline:candidacyState.accepted`         |
| completed hire       | Employment established                                                                                                                                                   | Hired                                 | 成約                           | 已录用                     | 已聘用                             | Weakening to accepted                                                                                            | `pipeline:candidacyState.converted`        |
| decision             | Result of a person's choice                                                                                                                                              | Decision                              | 決断                           | 决定                       | 決定                               | Confusing the choice with a hiring decision                                                                      | `decisions:detail.decisionHeading`         |
| comparison verdict   | Each axis meets the range, misses it, or falls outside but is reachable by fully remote work. Use one term for containment and intersection across all three namespaces. | Match / Mismatch / Reachable remotely | 一致 / 不一致 / リモートで届く | 符合 / 不符合 / 可远程办公 | 符合 / 不符合 / 可透過遠端工作達成 | 内側／外側, Inside/Outside, Within range, varying 範圍 or reusing `conditionState.doesNotApply` (不适用, 不適用) | `search:job.verdict.inside`                |

## Chinese spellings

Choose one spelling per meaning. Check the exceptions where a word has
another use.

| Meaning                                                            | zh-Hans    | zh-Hant    | Avoid                                                    | Context and exceptions                                                                                                                                                                                               |
| ------------------------------------------------------------------ | ---------- | ---------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Selection as a whole (Japanese `選考`)                             | `选拔`     | `甄選`     | `选考`, `選考`, Traditional `選拔`                       | For early or document screening use `筛选` or `甄選` as above. Simplified Chinese also uses `筛选` to filter lists or proposed times. Use `选拔` for tabs, details and history covering the whole selection process. |
| Job posting                                                        | `职位`     | `職缺`     | Traditional `職位` for a posting                         | Reserve `職位` for a role within a company (`profile:editor.field.position`, `profile:editor.work.addRole`).                                                                                                         |
| Matching (action and result)                                       | `匹配`     | `配對`     | Traditional `匹配`                                       | In Traditional Chinese use `人才媒合平台` for the marketplace category, `契合度` for degree of fit and `與公司整體不合` for a mismatch with the company as a whole.                                                  |
| Interview from proposed times through confirmation or cancellation | `面试`     | `面試`     | `面谈`, `面談`                                           | Japanese `面談` refers to the same interview. Distinguish a proposed slot from a confirmed interview.                                                                                                                |
| Personal data                                                      | `个人数据` | `個資`     | Traditional `個人資料` for all personal data             | Use `敏感個資` for sensitive personal data and `個人資料` for the profile included in deletion.                                                                                                                      |
| Profile                                                            | `个人资料` | `個人資料` | `档案`, `檔案`, `個人檔案` for a profile                 | `檔案` means file.                                                                                                                                                                                                   |
| Connected AI (Japanese `代理人AI`)                                 | `AI代理人` | `AI代理人` | `代理AI`, `代理人AI`                                     | Use this form of `代理人` on screen. Keep the settings tab `AI代理` because Japanese uses a distinct label (`AIエージェント`).                                                                                       |
| Email address                                                      | `邮箱`     | `電子郵件` | Simplified `电子邮件地址`, Traditional `電郵` and `信箱` | A received message in Simplified Chinese is `邮件`.                                                                                                                                                                  |
| Login session                                                      | `登录会话` | `工作階段` | Bare `会话` in Simplified, `會話` in Traditional         | Language levels use `日常會話` or `基础会话`.                                                                                                                                                                        |
| Optional input                                                     | `（可选）` | `（選填）` | Traditional `（可選）`                                   | Keep `可選` as a verb (`可選擇`) or for document requirements (`必須・可選`).                                                                                                                                        |
| Aptitude                                                           | `资质`     | `適性`     | Simplified `适性`                                        | Script conversion alone misses this distinction.                                                                                                                                                                     |
| Range                                                              | `–`        | `–`        | `〜` (U+301C)                                            | Use U+2013 without spaces (`{from}–{to}`).                                                                                                                                                                           |

## Preserve these distinctions

- Saving is private. It implies neither strong intent nor mutual interest.
  Expressing interest is the candidate's application and only route into
  selection. Selection requires mutual interest. The company proposes.
- A candidate and a company share one chat. Jobs are topics in that chat.
  Use the same word when staff open the chat from their inbox. Keep the
  chat distinct from a message, a notification and the generic `thread`
  that inboxes share. Never assume unsolicited messages from companies (ADR-0135). Avoid `scout`
  and `スカウト` (ADR-0172). Use the conversation row above.
- Preserve valid recruiting terms `招募` and `招聘`. Check only for the
  absence of retired words by namespace and key. In both Chinese locales,
  use `聊天` for the chat between a candidate and a company. Keep login
  sessions, language levels and dialog boxes distinct.
- Distinguish `accepted` from `converted`. Keep posting, requisition and
  posting content distinct.
- Preserve `matchwire`, URLs, API/MCP, code, locale tags and ICU argument names.

## Language review

The translation owner checks English, Japanese, the glossary and the screen.
A different reviewer checks actor, meaning and strength against both languages.
Preserve ICU argument names, URLs, tokens, newlines and accessibility copy.
Keep internal MW numbers out of values. Machine translation and script
conversion can help draft copy. Both still require review.

- English uses concise plain English and product terms. Remove mixed Japanese
  and phonetic transcriptions.
- Japanese follows current mocks, English meaning and existing Japanese
  guidance. Rewriting existing copy requires a separate issue.
- Simplified Chinese uses mainland script and terms (`职位`, `简历`, `选拔`,
  `招聘`). Avoid Traditional characters and Taiwan-specific terms.
- Traditional Chinese uses Taiwanese script and terms (`職缺`, `履歷`, `甄選`,
  `招募`). Reject Simplified characters, mainland terms and aliases or imports
  of Simplified resources.

Natural translations may coincide. Neither string differences nor individual
characters measure quality. `apps/web/app/locales-vocab.test.ts` rejects
unambiguous forbidden forms. Both locales reject `代理AI`, `代理人AI` and `〜`.
Simplified also rejects `选考`, `适性` and `电子邮件地址`. Traditional also
rejects `選考`, `選拔`, `電郵` and `（可選）`. Read `職位`, `檔案`, `會話` and
`信箱` in context. Update this glossary in the same PR for new concepts or
intentional exceptions and explain the reason in the PR body.

### Dashes, parentheses and colons

Follow [design §11](design/README.md) in every language. Separate only two
names or values, once per string. If either side is a sentence, clause or
explanation of the other, split the sentences, integrate the fact or give
the explanation its own element.

- In English use one spaced em dash (`{title} — {companyName}`). Never join
  clauses or bracket a phrase with dashes. Treat spaced hyphens and `--`
  the same way. Unspaced ranges (`{min}–{max}`, `1–2 days`), entire examples
  like `(e.g. …)` and formats like `HH:MM` do not count as separators.
- Keep parentheses immediately after the modified noun or value for a unit,
  format, count, date, state, requirement (`optional`, `required`), alternative
  name or example. Examples include `Note (optional)`, `Ended ({n})` and
  `Break (minutes)`. Remove clauses, instructions, reasons, necessary facts
  and detached end notes. Keep standalone values like `(opens in a new tab)`.
- Keep English colons between label and value (`Source: {source}`) and before
  a promised item, list or example, including a link or command on the next
  line. Remove them before a second sentence.
- For Chinese, follow Japanese sentence breaks where Japanese split a string.
  Judge remaining punctuation in Chinese even if Japanese kept or omitted
  it. Rewrite `已提案 {date} — 等待回答` as `已提案 {date}。等待回答。`.
  Apply the same parenthesis categories after the noun, including `可选`,
  `必填` and alternative names like `高等专门学校（KOSEN）`.
- Never use the explanatory Chinese double dash `——`. Use one spaced `—`
  between names or values (`{title} — matchwire`), without a colon.
  Judge both widths of parentheses and colons alike. Beside Han characters
  use `（）：，；？！` for `():,;?!`. Drop the ASCII space after a colon
  (`导入: {date}` becomes `导入：{date}`). Keep ASCII in alphanumeric
  sequences such as `HH:MM`, URLs, `2048×2048px` and `(+{n})`.

See [catalog checks and review gaps](i18n.md#english-and-chinese) for the
exact `pnpm i18n:check` rules. They inspect each plural and select branch in
`apps/web/app/locales/{en,zh-Hans,zh-Hant}/*.json`. Review unpunctuated
clauses, English parentheses and colons, Chinese insertions without sentence
endings, and text outside catalogs manually.
