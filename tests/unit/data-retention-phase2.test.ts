import { describe, expect, it } from "vitest";
import { disclosureHtml } from "@/lib/disclosure";
import { billingNotice, orgDeletionDue, type OrgBilling } from "@/lib/billing";
import { orgPurgeGate, stripePurgeClearance } from "../../supabase/functions/_shared/stripe-clearance";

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
    expect(orgDeletionDue(base, Date.parse("2026-10-10T00:00:00Z"))).toEqual({ at: "2026-12-30T00:00:00.000Z" });
    expect(orgDeletionDue({ ...base, billing_suspended: false })).toBeNull();
    expect(orgDeletionDue({ ...base, suspended_at: null })).toBeNull();
  });
  it("お知らせに削除予定日を出し、30日を切ったら強い色にする", () => {
    const early = billingNotice(base, true, Date.parse("2026-10-10T00:00:00Z"))!;
    expect(early.text).toContain("削除します");
    expect(early.tone).toBe("notice-warn");
    expect(billingNotice(base, true, Date.parse("2026-12-10T00:00:00Z"))!.tone).toBe("notice-danger");
  });
  it("最後の予告が遅れたら、画面の日付と残り日数もメールに書いた日付に合わせる", () => {
    const now = Date.parse("2026-12-27T00:00:00Z"); // 停止から87日後
    const late = { ...base, org_retention_notices: [
      { stage: "30d", due_at: "2026-12-30T00:00:00Z", notified_at: "2026-11-30T00:00:00Z" },
      { stage: "7d", due_at: "2027-01-03T00:00:00Z", notified_at: "2026-12-27T00:00:00Z" },
    ] };
    expect(orgDeletionDue(late, now)).toEqual({ at: "2027-01-03T00:00:00Z" });
    expect(billingNotice(late, true, now)!.text).toContain("（あと7日）");
    expect(billingNotice(late, true, now)!.text).not.toContain("12/30");
    expect(billingNotice(late, true, Date.parse("2027-01-04T00:00:00Z"))!.text).toContain("まもなく");
  });
  it("最後の予告を送る前に7日を切ったら日付を出さず、送信から少なくとも7日後と案内する", () => {
    const unsent = { ...base, org_retention_notices: [{ stage: "7d", due_at: "2026-12-30T00:00:00Z", notified_at: null }] };
    for (const at of ["2026-12-24T00:00:00Z", "2027-02-01T00:00:00Z"]) { // 期限の6日前と、期限を過ぎたあと
      const n = billingNotice(unsent, true, Date.parse(at))!;
      expect(n.text).toContain("予告メールの送信から少なくとも7日後");
      expect(n.text).not.toContain("まもなく");
      expect(n.tone).toBe("notice-danger");
    }
    expect(orgDeletionDue(unsent, Date.parse("2026-12-20T00:00:00Z"))).toEqual({ at: "2026-12-30T00:00:00.000Z" });
  });
  it("削除を始めた組織には、申し込みで再開できるとは書かない", () => {
    const n = billingNotice({ ...base, purge_started_at: "2026-12-31T00:00:00Z" }, true, Date.parse("2026-12-31T01:00:00Z"))!;
    expect(n.text).toContain("削除を始めています");
    expect(n.text).not.toContain("お申し込みいただくと");
    expect(n.link).toBe(false);
  });
});

describe("停止組織の削除前の Stripe 確認", () => {
  type Res = { data: { status?: string }[]; has_more?: boolean };
  const fake = (subs: Res, invoices: Record<string, number> = {}) => {
    const calls: string[] = [];
    const get = async (path: string): Promise<Res> => {
      calls.push(path);
      if (path.startsWith("subscriptions")) return subs;
      const st = new URLSearchParams(path.split("?")[1]).get("status")!;
      return { data: Array.from({ length: invoices[st] ?? 0 }, () => ({ status: st })) };
    };
    return { get, calls };
  };
  const done = { data: [{ status: "canceled" }, { status: "incomplete_expired" }] };

  it("Stripe の顧客がない組織は確認なしで削除できる", async () => {
    expect(await stripePurgeClearance(null, null)).toEqual({ ok: true });
  });
  it("契約がすべて終了し、支払える請求書がなければ削除できる", async () => {
    const f = fake(done);
    expect(await stripePurgeClearance(f.get, "cus_1")).toEqual({ ok: true });
    expect(f.calls.some((c) => c.includes("status=open")) && f.calls.some((c) => c.includes("status=uncollectible"))).toBe(true);
  });
  it("未払い・継続中の契約が残っていれば見送る", async () => {
    for (const st of ["past_due", "unpaid", "active", "trialing", "incomplete", "paused"]) {
      expect(await stripePurgeClearance(fake({ data: [{ status: "canceled" }, { status: st }] }).get, "cus_1")).toEqual({ ok: false, reason: `subscription_${st}` });
    }
  });
  it("再請求・支払いがありうる請求書（open・draft・uncollectible）が残っていれば見送る", async () => {
    for (const st of ["open", "draft", "uncollectible"]) {
      expect(await stripePurgeClearance(fake(done, { [st]: 1 }).get, "cus_1")).toEqual({ ok: false, reason: `invoice_${st}` });
    }
  });
  it("確認できない（設定なし・通信失敗・件数が多すぎる）ときは見送る", async () => {
    expect(await stripePurgeClearance(null, "cus_1")).toEqual({ ok: false, reason: "stripe_not_configured" });
    expect(await stripePurgeClearance(async () => { throw new Error("down"); }, "cus_1")).toEqual({ ok: false, reason: "stripe_unreachable" });
    expect(await stripePurgeClearance(fake({ ...done, has_more: true }).get, "cus_1")).toEqual({ ok: false, reason: "subscriptions_unchecked" });
  });
  it("組織を読めない・見つからないときは、Stripe を確かめずに見送る", async () => {
    let asked = false;
    const get = async () => { asked = true; return done; };
    expect(await orgPurgeGate({ data: null, error: { message: "permission denied" } }, get)).toEqual({ ok: false, reason: "organization_unreadable" });
    expect(await orgPurgeGate({ data: null, error: null }, get)).toEqual({ ok: false, reason: "organization_not_found" });
    expect(asked).toBe(false);
    // 読めたときは Stripe の確認に進む。削除の途中（再試行）なら確認済みなので進める
    expect(await orgPurgeGate({ data: { stripe_customer_id: "cus_1", purge_started_at: null }, error: null }, null)).toEqual({ ok: false, reason: "stripe_not_configured" });
    expect(await orgPurgeGate({ data: { stripe_customer_id: "cus_1", purge_started_at: new Date().toISOString() }, error: null }, null)).toEqual({ ok: true });
  });
});
