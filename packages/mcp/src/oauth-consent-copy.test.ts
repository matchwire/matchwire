import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requiredScopeForTool, toolServesRealm } from "./tool";
import { productTools } from "./tools";

const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
type Locale = (typeof LOCALES)[number];
type Words = Record<Locale, string>;

/**
 * What the consent screen owes one write tool. The screen shows two lines per
 * write scope: the summary line, read before anything is opened, and the full
 * line, read after "See all permissions" and in Settings › AI agents.
 *
 * - `summary`: the act reaches another party. It sends the person's or the
 *   organization's information to a party or an address that did not receive
 *   it before, or changes what is sent automatically; it speaks or decides
 *   toward the other side; or it publishes, unpublishes, creates or deletes
 *   something the other side or the public can see, or deletes a record of the
 *   person's own. Its words stand in both lines.
 * - `detail`: the act changes the person's or the organization's own records
 *   only. Its words stand in the full line.
 * - `covered`: the act is a case of another tool's act under the same scope.
 * - `private`: the act writes a note or a switch no other party sees, and
 *   sends, answers and deletes nothing.
 */
type Row =
  | { class: "summary" | "detail"; words: Words }
  | { class: "covered"; by: string }
  | { class: "private"; reason: string };

const words = (en: string, ja: string, zhHans: string, zhHant: string): Words => ({
  en,
  ja,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
});
const summary = (...w: [string, string, string, string]): Row => ({
  class: "summary",
  words: words(...w),
});
const detail = (...w: [string, string, string, string]): Row => ({
  class: "detail",
  words: words(...w),
});
const covered = (by: string): Row => ({ class: "covered", by });
const unseen = (reason: string): Row => ({ class: "private", reason });

const STAR = unseen("a private star on one pair, never shown to the other side");

/** Scope category → tool name → what the lines owe it. */
type ScopeTable = Record<string, Record<string, Row>>;

const CANDIDATE: ScopeTable = {
  application: {
    cancel_confirmed_interview: summary(
      "cancel a confirmed interview",
      "確定した面接",
      "取消已确认的面试",
      "取消已確認的面試",
    ),
    record_interview_intent: summary("continue", "継続", "继续", "繼續"),
    respond_interview_slot: summary(
      "interview times",
      "面接候補日",
      "回复面试时间",
      "回覆面試時間",
    ),
    withdraw_from_selection: summary("withdraw from selection", "辞退", "退出选拔", "退出甄選"),
  },
  conversation: {
    reply_to_conversation: summary("reply", "返信", "回复公司", "回覆公司"),
    set_reply_draft_setting: summary("reply drafts", "返信の下書き", "回复草稿", "回覆草稿"),
    request_proposal: summary(
      "other proposals",
      "別の求人の提案を依頼する",
      "请求其他提案",
      "要求其他提案",
    ),
  },
  disclosure: {
    add_refusal: summary(
      "companies you don't match with",
      "マッチングしない企業",
      "不进行匹配的企业",
      "不進行配對的企業",
    ),
    set_disclosure_policy: summary("disclosed", "開示する段階", "公开阶段", "公開階段"),
  },
  intent: {
    annotate_interest: STAR,
    answer_agreement: summary("agreements", "合意", "协议", "協議"),
    answer_proposal: summary("proposals", "提案", "提案", "提案"),
    delete_availability: summary("delete availability", "削除", "删除空闲时间", "刪除可用時間"),
    express_interest: summary(
      "apply by sending interest",
      "興味を送って応募",
      "通过表达兴趣应聘职位",
      "送出興趣來應徵職缺",
    ),
    pass_match_card: summary("pass on matches", "見送", "跳过匹配", "略過配對"),
    save_availability: summary(
      "add or delete availability",
      "空き時間",
      "添加或删除空闲时间",
      "新增或刪除可用時間",
    ),
    save_intent: summary("job-search intent", "転職意向", "求职意向", "求職意願"),
    set_person_interview_lead_time: detail("short notice", "直前の日程", "临近日程", "臨近日程"),
    set_person_time_zone: detail("time zone", "タイムゾーン", "时区", "時區"),
  },
  material: {
    decline_material_request: summary(
      "decline the request",
      "依頼を断る",
      "拒绝该请求",
      "拒絕該要求",
    ),
    grant_material_share: summary(
      "share documents with companies",
      "企業への資料の共有",
      "向公司分享资料",
      "向公司分享資料",
    ),
    register_material: detail("add documents", "資料の追加", "添加资料", "新增資料"),
    retry_material_import: covered("register_material"),
    set_material_disclosure_policy: summary(
      "automatic sharing",
      "自動共有の設定",
      "更改自动分享设置",
      "變更自動分享設定",
    ),
    share_material: summary(
      "share an eligible document, your name, registered email or phone",
      "氏名・登録メールアドレス・電話番号を共有する",
      "分享符合条件的资料、姓名、注册邮箱或电话",
      "分享符合條件的資料、姓名、註冊電子郵件或電話",
    ),
    withdraw_material_share: summary("withdraw access", "その撤回", "撤回访问", "撤回存取權"),
  },
  notification: {
    // The clause a person cannot guess from "delivery endpoint": events leave
    // matchwire for an address the app names.
    create_person_webhook_endpoint: summary(
      "add, change or delete delivery endpoints, which send your notification events to an address outside matchwire",
      "配信先の追加・変更・削除。配信先は、あなたの通知イベントをmatchwireの外のアドレスへ送ります",
      "添加、更改或删除推送地址。推送地址会把您的通知事件发送到matchwire之外的地址",
      "新增、變更或刪除傳送位址。傳送位址會把您的通知事件傳送到matchwire之外的位址",
    ),
    delete_person_webhook_endpoint: summary(
      "delete delivery endpoints",
      "配信先の追加・変更・削除",
      "删除推送地址",
      "刪除傳送位址",
    ),
    rotate_person_webhook_endpoint_secret: covered("update_person_webhook_endpoint"),
    set_notification_preference: summary(
      "change notification",
      "通知設定の変更",
      "更改通知",
      "變更通知",
    ),
    update_person_webhook_endpoint: summary(
      "change or delete delivery endpoints",
      "配信先の追加・変更",
      "更改或删除推送地址",
      "變更或刪除傳送位址",
    ),
  },
  profile: {
    add_private_conditions: detail(
      "add, disable or delete private conditions",
      "非公開条件を追加",
      "添加、停用或删除私密条件",
      "新增、停用或刪除私人條件",
    ),
    delete_private_condition: summary(
      "delete private conditions",
      "削除",
      "删除私密条件",
      "刪除私人條件",
    ),
    dismiss_frame_consultation: unseen(
      "sets one card of the person's own screen aside; nothing is sent, answered or deleted",
    ),
    dismiss_suggestion: unseen(
      "records that the person will not answer one request for a fact; the profile is not written and no party is told",
    ),
    import_resume: covered("update_candidate_profile"),
    save_conditions: detail("preferences", "希望条件", "偏好", "偏好"),
    set_drafting_instruction: detail(
      "drafting instructions",
      "下書きの指示",
      "起草指示",
      "草稿指示",
    ),
    set_private_condition_enabled: detail("disable", "無効化", "停用", "停用"),
    update_candidate_profile: summary("your profile", "プロフィール", "个人资料", "個人資料"),
  },
};

const EMPLOYER: ScopeTable = {
  brief: {
    adopt_org_brief_defaults: covered("save_job_brief"),
    apply_job_brief_revision_proposal: covered("save_job_brief"),
    dismiss_job_brief_revision_proposal: unseen(
      "leaves the brief as it is and records the dismissal inside the organization; no notification is sent",
    ),
    save_job_brief: summary("job briefs", "求人ブリーフ", "职位简报", "職缺簡報"),
    save_job_brief_org_override: covered("save_job_brief"),
    save_org_brief_defaults: summary(
      "default requirements",
      "組織共通の要件",
      "默认要求",
      "預設要求",
    ),
  },
  company: {
    save_company_profile: summary("company profile", "会社プロフィール", "公司资料", "公司資料"),
  },
  evaluation: {
    cancel_evaluation_request: detail(
      "cancel an open request",
      "未完了の依頼を取り消",
      "取消尚未完成的请求",
      "取消尚未完成的要求",
    ),
    request_evaluation: summary("request evaluations", "依頼", "请求评估", "要求評估"),
    save_candidate_evaluation: summary("save", "評価の保存", "保存", "儲存"),
    save_evaluation_request_item: covered("save_candidate_evaluation"),
  },
  intent: {
    annotate_interest: STAR,
    express_interest: summary(
      "decline a candidate’s interest",
      "届いた興味を断る",
      "婉拒候选人的兴趣",
      "婉拒候選人的興趣",
    ),
    pass_matched_candidate: summary("pass on matches", "マッチを見送る", "跳过匹配", "略過配對"),
    propose_jobs: summary("propose", "提案する", "提议", "提議"),
  },
  material: {
    request_evaluation_resume: covered("request_material"),
    request_material: summary(
      "request documents",
      "資料の共有を依頼",
      "请求候选人分享资料",
      "要求候選人分享資料",
    ),
  },
  pipeline: {
    cancel_interview_slot: summary("cancel interviews", "キャンセル", "取消面试", "取消面試"),
    confirm_interview_slot: covered("propose_interview_slot"),
    convert_candidacy: summary("hires", "成約", "录用", "錄用"),
    propose_interview_slot: summary("arrange", "面接の調整", "安排", "安排"),
    record_interview_verdict: summary("verdicts", "合否", "结果", "結果"),
    transition_candidacy: summary("selection stages", "選考段階", "选拔阶段", "甄選階段"),
    // Candidates see that a paused or closed job is not recruiting, and no new
    // selection opens: it reaches the other side.
    transition_requisition: summary(
      "pause, close or reopen hiring for a job",
      "選考の受付の一時停止・終了・再開",
      "暂停、结束或恢复职位的招聘受理",
      "暫停、結束或恢復職缺的招募受理",
    ),
  },
  pool: {
    add_talent_pool_member: summary("add", "追加", "加入人才库", "加入人才庫"),
    remove_talent_pool_member: summary("remove", "削除", "移除", "移除"),
  },
  posting: {
    add_job_conditions: summary(
      "add, pause or delete job conditions",
      "求人条件の追加",
      "添加、停用或删除职位条件",
      "新增、停用或刪除職缺條件",
    ),
    create_job_posting: summary("create", "作成", "创建", "建立"),
    delete_job_condition: summary(
      "delete job conditions",
      "無効化・削除",
      "删除职位条件",
      "刪除職缺條件",
    ),
    grant_job_external_publication: summary("authorize", "外部掲載の許可", "允许", "允許"),
    publish_job_posting: summary(
      "publish or unpublish jobs",
      "公開・公開停止",
      "发布或下架职位",
      "發布或下架職缺",
    ),
    set_job_condition_enabled: summary("pause", "無効化", "停用", "停用"),
    unpublish_job_posting: summary("unpublish", "公開停止", "下架", "下架"),
    update_job_posting: summary("edit", "更新", "编辑", "編輯"),
    withdraw_job_external_publication: summary(
      "withdraw external publication",
      "外部掲載の許可・撤回",
      "撤销对外发布",
      "撤銷對外發布",
    ),
  },
  thread: {
    propose_conversation_interview_slot: summary(
      "propose interview times",
      "面接日時を提案",
      "提议面试时间",
      "提議面試時間",
    ),
    record_agreement: summary("record agreements", "合意を記録", "记录协议", "記錄協議"),
    reply_to_candidate: summary("send messages", "メッセージを送り", "发送消息", "傳送訊息"),
    save_thread_workstate: unseen(
      "the hiring team's own triage state and assignee on a thread; the candidate sees none of it",
    ),
  },
};

/**
 * The evaluator seat reads its own three lines, and each is both the summary
 * and the full line. A person in this seat can still be the requester of an
 * evaluation request filed before their role changed, and the ledger lets a
 * requester cancel, so the line names it.
 */
const EVALUATOR: ScopeTable = {
  evaluation: {
    cancel_evaluation_request: detail(
      "cancel an open evaluation request",
      "未完了の評価依頼は取り消せます",
      "取消您本人提出的尚未完成的评估请求",
      "取消您本人提出的尚未完成的評估要求",
    ),
    save_evaluation_request_item: summary(
      "save your evaluations",
      "評価とコメントを保存",
      "保存对指派给您的候选人的评估",
      "儲存對指派給您的候選人的評估",
    ),
  },
  material: {
    request_evaluation_resume: summary(
      "request a résumé",
      "経歴書をリクエスト",
      "索取简历",
      "索取履歷",
    ),
  },
};

const REMOVAL_WORDS: Record<Locale, readonly string[]> = {
  en: ["remove", "delete", "undo", "revoke"],
  ja: ["解除", "削除", "取り消し", "取消", "除外", "外す"],
  "zh-Hans": ["移除", "解除", "删除", "取消"],
  "zh-Hant": ["移除", "解除", "刪除", "取消"],
};

type Catalog = { [key: string]: string | Catalog };

function catalog(locale: Locale, name: "auth" | "connections"): Catalog {
  return JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(`../../../apps/web/app/locales/${locale}/${name}.json`, import.meta.url),
      ),
      "utf8",
    ),
  ) as Catalog;
}

/** The string at a dotted path, lower-cased; "" when the catalog has none. */
function line(root: Catalog, path: string): string {
  let node: string | Catalog | undefined = root;
  for (const key of path.split(".")) node = typeof node === "object" ? node[key] : undefined;
  return typeof node === "string" ? node.toLowerCase() : "";
}

/** Scope category → the sorted names of the write tools the registry opens under it. */
function registered(serves: (tool: (typeof productTools)[number]) => boolean) {
  const byCategory: Record<string, string[]> = {};
  for (const tool of productTools) {
    if (!serves(tool)) continue;
    const [category, verb] = requiredScopeForTool(tool).split(":");
    if (verb !== "write" || category === undefined) continue;
    byCategory[category] = [...(byCategory[category] ?? []), tool.name].sort();
  }
  return byCategory;
}

function classified(table: ScopeTable) {
  return Object.fromEntries(
    Object.entries(table).map(([category, rows]) => [category, Object.keys(rows).sort()]),
  );
}

// `toolServesRealm`, not `tool.realm === "candidate"`: a `realm: "both"`
// tool reaches each face, so it claims a row on each side.
const SIDES = [
  {
    side: "candidate",
    table: CANDIDATE,
    registry: registered((tool) => toolServesRealm(tool, "candidate")),
    summaryKey: (category: string) => `oauthConsent.purpose.${category}_write`,
    fullKey: (category: string) => `oauthConsent.scope.${category}_write`,
  },
  {
    side: "staff",
    table: EMPLOYER,
    registry: registered((tool) => toolServesRealm(tool, "employer")),
    summaryKey: (category: string) => `orgOauthConsent.purpose.${category}_write`,
    fullKey: (category: string) => `orgOauthConsent.scope.${category}_write`,
  },
  {
    side: "evaluator seat",
    table: EVALUATOR,
    registry: registered(
      (tool) => toolServesRealm(tool, "employer") && tool.evaluatorSeat === true,
    ),
    summaryKey: (category: string) => `orgOauthConsent.evaluator.scope.${category}_write`,
    fullKey: (category: string) => `orgOauthConsent.evaluator.scope.${category}_write`,
  },
] as const;

describe.each(SIDES)("consent copy for the write scopes, $side", (face) => {
  it("the table classifies exactly the write tools each scope opens — by identity, never a floor", () => {
    expect(classified(face.table)).toEqual(face.registry);
  });

  it("a covered row names a tool of its own scope that speaks for itself, and a private row says why", () => {
    for (const [category, rows] of Object.entries(face.table)) {
      for (const [tool, row] of Object.entries(rows)) {
        if (row.class === "covered") {
          const by = rows[row.by];
          expect(by, `${category}: ${tool} is covered by ${row.by}`).toBeDefined();
          expect(by?.class, `${category}: ${row.by} covers ${tool}`).not.toBe("covered");
        }
        if (row.class === "private") expect(row.reason.trim(), tool).not.toBe("");
      }
    }
  });

  it.each(LOCALES)("%s: each line carries the words its tools' classes require", (locale) => {
    const auth = catalog(locale, "auth");
    for (const [category, rows] of Object.entries(face.table)) {
      const short = line(auth, face.summaryKey(category));
      const full = line(auth, face.fullKey(category));
      expect(short, `${locale} ${face.summaryKey(category)}`).not.toBe("");
      expect(full, `${locale} ${face.fullKey(category)}`).not.toBe("");
      for (const [tool, row] of Object.entries(rows)) {
        if (row.class !== "summary" && row.class !== "detail") continue;
        const word = row.words[locale].toLowerCase();
        expect(full, `${locale} ${face.fullKey(category)} must name ${tool}`).toContain(word);
        if (row.class === "summary") {
          expect(short, `${locale} ${face.summaryKey(category)} must name ${tool}`).toContain(word);
        }
      }
    }
  });
});

describe("candidate consent copy for disclosure:write", () => {
  it.each(LOCALES)("%s: neither line promises a removal", (locale) => {
    const auth = catalog(locale, "auth");
    for (const key of [
      "oauthConsent.purpose.disclosure_write",
      "oauthConsent.scope.disclosure_write",
    ]) {
      const copy = line(auth, key);
      expect(copy, `${locale} ${key}`).not.toBe("");
      for (const word of REMOVAL_WORDS[locale]) {
        expect(copy, `${locale} ${key} must not promise a removal`).not.toContain(word);
      }
    }
  });
});

describe("candidate consent copy for material:write", () => {
  // The word list above holds the act of sharing; this holds its condition,
  // the half a person would not expect: a private item is shared on request.
  const EVEN_IF_PRIVATE: Words = words(
    "even if private",
    "非公開でも",
    "即使已设为私密",
    "即使已設為私人",
  );

  it.each(LOCALES)("%s: the short line says that private items are shared on request", (locale) => {
    expect(line(catalog(locale, "auth"), "oauthConsent.purpose.material_write")).toContain(
      EVEN_IF_PRIVATE[locale],
    );
  });
});

describe("the consent screen names the ending of a connection as Settings does", () => {
  it.each(LOCALES)("%s: each sentence carries the word on the Settings button", (locale) => {
    const auth = catalog(locale, "auth");
    const button = line(catalog(locale, "connections"), "revoke");
    expect(button, `${locale} connections.json revoke`).not.toBe("");
    for (const key of [
      "oauthConsent.trust.revoke",
      "orgOauthConsent.trust.revoke",
      "orgOauthConsent.evaluator.trust.revoke",
    ]) {
      expect(line(auth, key), `${locale} ${key}`).toContain(button);
    }
  });
});
