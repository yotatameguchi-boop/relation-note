"use server";
import { headers } from "next/headers";
import { createAdminClient } from "@/lib/supabase/admin";
import { clientIp, checkFormToken, hashIp } from "@/lib/publicForm-server";
import { CONSENT_KEY, HONEYPOT_FIELD, validateAnswers, type AnswerValues, type Question } from "@/lib/publicForm";

export type SubmitState = {
  done?: boolean; error?: string; errors?: Record<string, string>; values?: AnswerValues; consent?: boolean;
};

const CLOSED: Record<string, string> = {
  closed: "受付は終了しました。", full: "定員に達したため、受付を終了しました。",
  suspended: "現在、受付を停止しています。", unpublished: "現在、受付を停止しています。", not_found: "このフォームは見つかりません。",
};

/** 公開フォームの送信。ログインなしで呼ばれるので、組織の指定は受け取らず slug から決める。回答内容はログに出さない。 */
export async function submitPublicForm(_prev: SubmitState, fd: FormData): Promise<SubmitState> {
  const slug = String(fd.get("slug") ?? "");
  if (!/^[0-9a-f]{24}$/.test(slug)) return { error: CLOSED.not_found };
  // 人には見えない欄が埋まっていたら機械の送信とみなし、保存せず完了したように見せる
  if (String(fd.get(HONEYPOT_FIELD) ?? "")) return { done: true };

  const db = createAdminClient();
  const { data: form, error: loadError } = await db.rpc("get_public_form", { p_slug: slug });
  if (loadError) {
    console.error("public form load failed", loadError.code);
    return { error: "送信できませんでした。時間をおいてもう一度お試しください。" };
  }
  const f = form as { state: string; questions?: Question[]; privacy_note?: string } | null;
  if (!f) return { error: CLOSED.not_found };
  if (f.state !== "open") return { error: CLOSED[f.state] ?? CLOSED.closed };

  const { raw, errors, values } = validateAnswers(f.questions ?? [], fd);
  const consent = fd.get("consent") === "on";
  if (Object.keys(errors).length || !consent) {
    return { errors, values, consent, error: consent ? "入力内容をご確認ください。" : Object.keys(errors).length ? "入力内容をご確認のうえ、個人情報の取り扱いへの同意にチェックを入れてください。" : "個人情報の取り扱いをご確認のうえ、同意にチェックを入れてください。" };
  }

  const token = checkFormToken(slug, String(fd.get("token") ?? ""));
  if (!token.ok) {
    return { values, consent, error: token.reason === "too_fast" ? "送信が早すぎます。内容をご確認のうえ、もう一度「送信する」を押してください。" : "画面の有効期限が切れました。ページを再読み込みしてもう一度お試しください。" };
  }

  // 同意した文面も回答と一緒に残す（あとから文面を変えても、何に同意したかが分かるように）
  const answers = { ...raw, [CONSENT_KEY]: `同意する（${f.privacy_note ?? ""}）` };
  const { data, error } = await db.rpc("submit_public_form", {
    p_slug: slug, p_answers: answers, p_nonce: token.nonce, p_ip_hash: hashIp(clientIp(await headers())),
  });
  if (error) {
    console.error("public form submit failed", error.code);
    return { values, consent, error: "送信できませんでした。時間をおいてもう一度お試しください。" };
  }
  const status = (data as { status: string }).status;
  if (status === "accepted") return { done: true };
  if (status === "rate_limited") return { values, consent, error: "送信が集中しています。少し時間をおいてもう一度お試しください。" };
  return { error: CLOSED[status] ?? CLOSED.closed };
}
