// 停止組織を削除してよいか、Stripe 側で確かめる（ワーカーとテストで共有。Deno / Node の両方で動く）。
// 削除後に請求・再請求が成立すると返金対象を拾えなくなるため、次のどれかに当たれば削除を見送る。
//   ・終了していない契約（canceled / incomplete_expired 以外）が残っている
//   ・支払える状態の請求書（open・draft・uncollectible）が残っている
//   ・Stripe の設定がない、または問い合わせに失敗した（確認できないときは消さない）
export type StripeGet = (path: string) => Promise<{ data: { status?: string }[]; has_more?: boolean }>;

export type Clearance = { ok: true } | { ok: false; reason: string };

const DONE_SUBSCRIPTION = ["canceled", "incomplete_expired"];
const PAYABLE_INVOICE = ["open", "draft", "uncollectible"];

export async function stripePurgeClearance(get: StripeGet | null, customer: string | null): Promise<Clearance> {
  if (!customer) return { ok: true }; // Stripe の顧客を作っていない（申し込みの手続きをしていない）
  if (!get) return { ok: false, reason: "stripe_not_configured" };
  try {
    const c = encodeURIComponent(customer);
    const subs = await get(`subscriptions?customer=${c}&status=all&limit=100`);
    const live = subs.data.find((s) => !DONE_SUBSCRIPTION.includes(s.status ?? ""));
    if (live) return { ok: false, reason: `subscription_${live.status}` };
    if (subs.has_more) return { ok: false, reason: "subscriptions_unchecked" };
    for (const st of PAYABLE_INVOICE) {
      const inv = await get(`invoices?customer=${c}&status=${st}&limit=1`);
      if (inv.data.length) return { ok: false, reason: `invoice_${st}` };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "stripe_unreachable" };
  }
}

/** Stripe API の GET（秘密鍵が無ければ null） */
export function stripeGetter(key: string | undefined, base = "https://api.stripe.com"): StripeGet | null {
  if (!key) return null;
  return async (path) => {
    const res = await fetch(`${base.replace(/\/$/, "")}/v1/${path}`, { headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(`stripe ${res.status}`);
    return await res.json();
  };
}

/** 削除ジョブの事前確認。組織を読めない・見つからないときも、Stripe を確かめられないときと同じく見送る */
export type OrgPurgeRow = { stripe_customer_id: string | null; purge_started_at: string | null };
export async function orgPurgeGate(
  read: { data: OrgPurgeRow | null; error: unknown },
  get: StripeGet | null,
): Promise<Clearance> {
  if (read.error) return { ok: false, reason: "organization_unreadable" };
  if (!read.data) return { ok: false, reason: "organization_not_found" };
  if (read.data.purge_started_at) return { ok: true }; // 削除の途中（再試行）。確認は始める前に済んでいる
  return stripePurgeClearance(get, read.data.stripe_customer_id);
}
