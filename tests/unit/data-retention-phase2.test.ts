import { describe, expect, it } from "vitest";
import { disclosureHtml } from "@/lib/disclosure";
import { billingNotice, orgDeletionDue, type OrgBilling } from "@/lib/billing";

describe("本人へのデータ開示（印刷用HTML）", () => {
  const data = {
    exported_at: "2026-12-06T00:00:00Z", organization: "テスト<団体>",
    person: { 氏名: "<script>alert(1)</script>", 参加回数: 3 },
    contacts: [{ 種類: "email", 値: "a@example.org" }], tags: [], sensitive_fields: { アレルギー: "そば" },
    form_submissions: [{ 回答: { "名前\"": "x' onload='y" } }],
  };
  const html = disclosureHtml(data);
  it("値をすべてエスケープし、スクリプトを含めない", () => {
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("x' onload");
    expect(html).toContain("テスト&lt;団体&gt;");
  });
  it("項目を日本語の見出しで出し、空の項目は（なし）にする", () => {
    for (const h of ["基本情報", "連絡先", "タグ", "要配慮の項目", "応募・申し込みの回答"]) expect(html).toContain(`<h2>${h}</h2>`);
    expect(html).toContain("（なし）");
    expect(html).toContain("a@example.org");
  });
  it("決まった順に並べる", () => {
    const heads = [...html.matchAll(/<h2>([^<]+)<\/h2>/g)].map((m) => m[1]);
    expect(heads).toEqual(["基本情報", "連絡先", "タグ", "要配慮の項目", "応募・申し込みの回答"]);
  });
});

describe("停止中の組織の削除予定日", () => {
  const base: OrgBilling = {
    status: "suspended", billing_suspended: true, subscription_status: "trialing", trial_ends_at: "2026-09-01T00:00:00Z",
    current_period_end: null, cancel_at_period_end: false, suspended_at: "2026-10-01T00:00:00Z",
  };
  it("契約切れで停止した日から90日後", () => {
    expect(orgDeletionDue(base)).toBe("2026-12-30T00:00:00.000Z");
    expect(orgDeletionDue({ ...base, billing_suspended: false })).toBeNull();
    expect(orgDeletionDue({ ...base, suspended_at: null })).toBeNull();
  });
  it("お知らせに削除予定日を出し、30日を切ったら強い色にする", () => {
    const early = billingNotice(base, true, Date.parse("2026-10-10T00:00:00Z"))!;
    expect(early.text).toContain("削除します");
    expect(early.tone).toBe("notice-warn");
    expect(billingNotice(base, true, Date.parse("2026-12-10T00:00:00Z"))!.tone).toBe("notice-danger");
  });
  it("削除を始めた組織には、申し込みで再開できるとは書かない", () => {
    const n = billingNotice({ ...base, purge_started_at: "2026-12-31T00:00:00Z" }, true, Date.parse("2026-12-31T01:00:00Z"))!;
    expect(n.text).toContain("削除を始めています");
    expect(n.text).not.toContain("お申し込みいただくと");
    expect(n.link).toBe(false);
  });
});
