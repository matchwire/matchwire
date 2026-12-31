import { describe, expect, it } from "vitest";
import { localeTestInstance } from "../i18n/test-instance";
import { type OrgActionErrorReason, orgActionErrorLabel } from "./org-action-labels";

const REASONS = [
  "already_member",
  "duplicate_person_email",
  "invalid_invitation",
  "invalid_role",
  "invitation_not_pending",
  "invitation_url_unavailable",
  "last_admin",
  "member_not_found",
  "organization_name_required",
  "staff_account_exists",
  "staff_email_taken",
] as const satisfies readonly OrgActionErrorReason[];

describe("org action labels", () => {
  it("keeps every established Japanese refusal byte-identical", () => {
    const t = localeTestInstance("ja").t;
    expect(
      Object.fromEntries(REASONS.map((reason) => [reason, orgActionErrorLabel(t, reason)])),
    ).toEqual({
      already_member: "このメールアドレスの人は既にメンバーです。",
      duplicate_person_email: "このメールアドレスは別のアカウントで使用されています。",
      invalid_invitation: "有効なメールアドレスを入力し、ロールを選択してください。",
      invalid_role: "ロールが不正です。",
      invitation_not_pending: "この招待は受諾済みか、既に存在しません。",
      invitation_url_unavailable: "招待URLを取り出せません。招待を再送信してください。",
      last_admin:
        "この人は組織の最後の管理者のため、降格・削除できません。先に他のメンバーを管理者にしてください。",
      member_not_found: "対象のメンバーが見つかりません。",
      organization_name_required: "組織名を入力してください。",
      staff_account_exists: "このメールアドレスには既にスタッフアカウントがあります。",
      staff_email_taken:
        "このメールアドレスは、別の組織のスタッフアカウントで使われています。別のメールアドレスで招待してください。",
    });
  });
});
