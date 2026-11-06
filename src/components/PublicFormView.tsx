"use client";
import { useActionState } from "react";
import { submitPublicForm, type SubmitState } from "@/app/f/[slug]/actions";
import { PublicFormFields } from "@/components/PublicFormFields";
import { HONEYPOT_FIELD, type Question } from "@/lib/publicForm";

/** 回答者が入力する画面。JavaScript が動かない環境でも送信できる（サーバーアクションの標準の動き） */
export function PublicFormView({ slug, token, questions, privacyNote, orgName, successMessage }: {
  slug: string; token: string; questions: Question[]; privacyNote: string; orgName: string; successMessage: string;
}) {
  const [state, action, pending] = useActionState<SubmitState, FormData>(submitPublicForm, {});
  if (state.done) {
    return (
      <div className="pf-done" role="status">
        <h2>送信しました</h2>
        <p style={{ whiteSpace: "pre-wrap" }}>{successMessage || `お申し込みありがとうございました。内容を確認のうえ、${orgName}からご連絡します。`}</p>
      </div>
    );
  }
  return (
    <form action={action} noValidate>
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="token" value={token} />
      <div className="pf-hp" aria-hidden="true">
        <label>この欄は空のままにしてください<input type="text" name={HONEYPOT_FIELD} tabIndex={-1} autoComplete="off" /></label>
      </div>
      <PublicFormFields questions={questions} values={state.values} errors={state.errors} />
      <div className="pf-privacy">
        <div className="pf-label">個人情報の取り扱い</div>
        <p className="small" style={{ whiteSpace: "pre-wrap", margin: "4px 0 10px" }}>{privacyNote}</p>
        <label className="pf-choice" key={String(state.consent)}><input type="checkbox" name="consent" defaultChecked={state.consent} required />上記に同意する<span className="pf-required">必須</span></label>
      </div>
      {state.error && <div className="notice notice-danger" role="alert">{state.error}</div>}
      <button className="pf-submit" disabled={pending}>{pending ? "送信しています…" : "送信する"}</button>
    </form>
  );
}
