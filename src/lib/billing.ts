// 契約状態の表示（画面上部のお知らせと「料金・契約」ページで使う）。サーバー・クライアントどちらからも使える純粋な関数。
import { fmtDate, nowMs } from "@/lib/format";

export type OrgBilling = {
  status: string;
  billing_suspended: boolean;
  subscription_status: string;
  trial_ends_at: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  suspended_at?: string | null;
  /** 停止から90日を過ぎて削除を始めた日時（以後は再開できない） */
  purge_started_at?: string | null;
  /** 削除の予告メール（notified_at は送信に成功した日時、due_at はメールに書いた削除日） */
  org_retention_notices?: { stage: string; due_at: string; notified_at: string | null }[] | null;
};

const DAY = 86400e3;

/** 契約切れで停止してから、データを削除するまでの日数（DB の org_deletion_due と同じ） */
export const SUSPENDED_RETENTION_DAYS = 90;

/** 最後の予告メール（7日前）を送ってから、削除するまでに必ず空ける日数（DB の process_suspended_orgs と同じ） */
export const FINAL_NOTICE_DAYS = 7;

/**
 * 契約切れで停止中の組織を削除する予定日。対象でなければ null。
 * 最後の予告を送ったあとは、メールに書いた日付に合わせる（送信が遅れると、停止から90日より後になる）。
 * まだ送っていないのに90日まで7日を切っているときは、日付が決まっていないので at を null にする。
 */
export function orgDeletionDue(b: OrgBilling, now = nowMs()): { at: string | null } | null {
  if (b.status !== "suspended" || !b.billing_suspended || !b.suspended_at) return null;
  const final = b.org_retention_notices?.find((n) => n.stage === "7d" && n.notified_at);
  if (final) return { at: final.due_at };
  const due = Date.parse(b.suspended_at) + SUSPENDED_RETENTION_DAYS * DAY;
  return { at: due - now < FINAL_NOTICE_DAYS * DAY ? null : new Date(due).toISOString() };
}

export const SUBSCRIPTION_LABEL: Record<string, string> = {
  trialing: "無料期間",
  active: "契約中",
  past_due: "支払いの確認待ち",
  canceled: "解約済み",
  unpaid: "未払い",
  incomplete: "手続き未完了",
  complimentary: "無償提供",
};

// 契約の更新履歴の表示用（Stripe 側の状態と通知の種類）
export const STRIPE_STATUS_LABEL: Record<string, string> = {
  trialing: "申し込み済み（無料期間中）",
  active: "支払い中",
  past_due: "支払い失敗（再請求中）",
  canceled: "解約",
  unpaid: "未払い",
  incomplete: "手続き未完了",
  incomplete_expired: "手続き期限切れ",
  paused: "一時停止",
};
export const BILLING_EVENT_LABEL: Record<string, string> = {
  "checkout.session.completed": "申し込み",
  "customer.subscription.created": "契約の作成",
  "customer.subscription.updated": "契約の変更",
  "customer.subscription.deleted": "契約の終了",
  "invoice.paid": "支払い完了",
  "invoice.payment_failed": "支払い失敗",
};

/** 画面上部に出すお知らせ。出す必要がなければ null */
export function billingNotice(b: OrgBilling, owner: boolean, now = nowMs()) {
  const link = owner;
  if (b.status === "suspended" && b.billing_suspended && b.purge_started_at) {
    return { tone: "notice-danger", suspended: true, link: false,
      text: "停止から90日を過ぎたため、この組織のデータの削除を始めています。お申し込みによる再開はできません。" };
  }
  if (b.status === "suspended" && b.billing_suspended) {
    const why = b.subscription_status === "trialing" ? "無料期間が終了しました" : b.subscription_status === "canceled" ? "契約期間が終了しました" : "お支払いが確認できていません";
    const due = orgDeletionDue(b, now);
    const left = due?.at ? Math.ceil((Date.parse(due.at) - now) / DAY) : null;
    const when = !due ? ""
      : !due.at ? `このままの場合、削除の予告メールの送信から少なくとも${FINAL_NOTICE_DAYS}日後に、組織のデータをすべて削除します。`
      : left! > 0 ? `このままの場合、${fmtDate(due.at)}に組織のデータをすべて削除します（あと${left}日）。`
      : "このままの場合、まもなく組織のデータをすべて削除します。";
    return {
      tone: due && (left === null || left <= 30) ? "notice-danger" : "notice-warn", suspended: true, link,
      text: `${why}。データの閲覧と出力のみ行えます。${owner ? "お申し込みいただくと、すぐに元どおり使えます。" : "組織のオーナーにお問い合わせください。"}` +
        (when && `${when}必要なデータは出力しておいてください。`),
    };
  }
  if (b.subscription_status === "trialing") {
    const left = Math.ceil((Date.parse(b.trial_ends_at) - now) / DAY);
    if (left > 7) return null;
    return { tone: "notice-info", suspended: false, link, text: `無料期間は残り${Math.max(left, 0)}日（${fmtDate(b.trial_ends_at)}まで）です。` };
  }
  if (b.subscription_status === "past_due" || b.subscription_status === "unpaid") {
    return { tone: "notice-danger", suspended: false, link, text: "お支払いが確認できていません。お支払い方法をご確認ください。" };
  }
  if (b.cancel_at_period_end && b.current_period_end) {
    return { tone: "notice-info", suspended: false, link, text: `解約の手続き済みです。${fmtDate(b.current_period_end)}まで利用できます。` };
  }
  return null;
}
