"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { savePublicForm } from "@/app/orgs/[orgId]/forms/actions";
import { PublicFormFields } from "@/components/PublicFormFields";
import { QUESTION_TARGETS, QUESTION_TYPE_LABEL, definitionProblems, fitTarget, type Question, type QuestionType } from "@/lib/publicForm";

type CustomField = { key: string; label: string; field_type: string; options: string[] };
type Draft = {
  title: string; description: string; questions: Question[]; privacy_note: string; success_message: string;
  closes_at: string | null; max_responses: number | null;
};
// 選択肢は入力中の改行を保つため、文字列のまま持つ
type Row = Question & { optionsText: string };

const CUSTOM_TYPE: Record<string, QuestionType> = {
  text: "text", long_text: "long_text", number: "number", date: "date", select: "select", multi_select: "multi_select",
  checkbox: "checkbox", url: "text", email: "email", phone: "phone",
};

const JST = 9 * 3600e3;
const toLocalInput = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() + JST).toISOString().slice(0, 16) : "");
const fromLocalInput = (v: string) => (v ? new Date(`${v}:00+09:00`).toISOString() : null);
const newId = () => `q${Math.random().toString(36).slice(2, 10)}`;
const splitOptions = (t: string) => t.split("\n").map((s) => s.trim()).filter(Boolean);
const hasOptions = (t: QuestionType) => t === "select" || t === "multi_select";

export function PublicFormBuilder({ orgId, connId, admin, url, published, customFields, initial }: {
  orgId: string; connId: string; admin: boolean; url: string; published: boolean; customFields: CustomField[]; initial: Draft;
}) {
  const router = useRouter();
  const [title, setTitle] = useState(initial.title);
  const [description, setDescription] = useState(initial.description);
  const [privacy, setPrivacy] = useState(initial.privacy_note);
  const [success, setSuccess] = useState(initial.success_message);
  const [closes, setCloses] = useState(toLocalInput(initial.closes_at));
  const [max, setMax] = useState(initial.max_responses ? String(initial.max_responses) : "");
  const [rows, setRows] = useState<Row[]>(() => initial.questions.map((q) => ({ ...q, optionsText: (q.options ?? []).join("\n") })));
  const [msg, setMsg] = useState<{ ok?: string; error?: string }>({});
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const questions: Question[] = rows.map(({ optionsText, ...q }) => ({ ...q, label: q.label.trim(), options: hasOptions(q.type) ? splitOptions(optionsText) : [] }));
  const patch = (id: string, change: Partial<Row>) => {
    setMsg({});
    setRows((rs) => rs.map((r) => (r.id === id ? (fitTarget({ ...r, ...change }) as Row) : r)));
  };
  const move = (i: number, d: number) => setRows((rs) => {
    const next = [...rs];
    [next[i], next[i + d]] = [next[i + d], next[i]];
    return next;
  });

  const setTarget = (r: Row, target: string) => {
    if (target.startsWith("custom:")) {
      // 追加項目に入れる質問は、追加項目と同じ種類・選択肢にする（違うと登録できない）
      const f = customFields.find((c) => c.key === target.slice(7));
      if (f) return patch(r.id, { target, type: CUSTOM_TYPE[f.field_type] ?? "text", optionsText: (f.options ?? []).join("\n") });
    }
    const types = QUESTION_TARGETS.find((t) => t.value === target)?.types;
    patch(r.id, { target, type: types && !types.includes(r.type) ? types[0] : r.type });
  };

  const save = async (publish?: boolean) => {
    const closesIso = fromLocalInput(closes);
    const maxN = max.trim() ? Number(max) : null;
    const problems = definitionProblems({ title, privacy_note: privacy, questions });
    if (maxN !== null && (!Number.isInteger(maxN) || maxN <= 0)) problems.push("受付の上限は1以上の整数で入力してください。");
    if (problems.length) return setMsg({ error: problems.join(" ") });
    setBusy(true);
    setMsg({});
    const r = await savePublicForm(orgId, connId, {
      title, description, questions, privacy_note: privacy, success_message: success, closes_at: closesIso, max_responses: maxN,
    }, publish);
    setBusy(false);
    if (r.error) return setMsg({ error: r.error });
    setMsg({ ok: publish === true ? "公開しました。このページ上部のURLを、回答してほしい方に伝えてください。" : publish === false ? "公開を停止しました。回答は受け付けなくなります。" : "保存しました。" });
    router.refresh();
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* コピーできない環境では URL を手で選んでもらう */ }
  };

  return (
    <>
      <div className="card">
        <div className="spread">
          <h2 style={{ margin: 0 }}>公開の状態</h2>
          {published ? <span className="badge badge-ok">公開中</span> : <span className="badge">下書き（まだ回答を受け付けていません）</span>}
        </div>
        <div className="fb-url" style={{ marginTop: 10 }}>
          <code>{url}</code>
          <button type="button" className="btn-secondary" onClick={copy}>{copied ? "コピーしました" : "URLをコピー"}</button>
          {published && <a className="btn btn-secondary" href={url} target="_blank" rel="noreferrer">開く</a>}
        </div>
        <p className="small muted" style={{ marginBottom: 0 }}>URL を知っている人なら、ログインせずに回答できます。検索エンジンには載りません。</p>
      </div>

      <div className="fb-layout">
        <div>
          <div className="card">
            <h2 style={{ marginTop: 0 }}>フォームの内容</h2>
            <fieldset disabled={!admin} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
              <label className="field" style={{ display: "block" }}>タイトル<input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} /></label>
              <label className="field" style={{ display: "block" }}>説明（任意）<textarea value={description} maxLength={2000} rows={3} onChange={(e) => setDescription(e.target.value)} placeholder="日時・場所・対象などの案内" /></label>

              <h3>質問</h3>
              {rows.map((r, i) => {
                const isName = r.target === "full_name";
                return (
                  <div key={r.id} className="fb-question">
                    <label className="field" style={{ display: "block" }}>質問文
                      <input value={r.label} maxLength={80} onChange={(e) => patch(r.id, { label: e.target.value })} />
                    </label>
                    <div className="fb-question-row">
                      <label className="field">種類
                        <select value={r.type} disabled={isName || (r.target ?? "").startsWith("custom:")} onChange={(e) => patch(r.id, { type: e.target.value as QuestionType })}>
                          {(Object.keys(QUESTION_TYPE_LABEL) as QuestionType[]).map((t) => <option key={t} value={t}>{QUESTION_TYPE_LABEL[t]}</option>)}
                        </select>
                      </label>
                      <label className="field">登録先
                        <select value={r.target ?? "attr"} disabled={isName} onChange={(e) => setTarget(r, e.target.value)}>
                          {QUESTION_TARGETS.filter((t) => t.value !== "full_name" || isName).map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                          {customFields.map((f) => <option key={f.key} value={`custom:${f.key}`}>追加項目：{f.label}</option>)}
                        </select>
                      </label>
                    </div>
                    {hasOptions(r.type) && (
                      <label className="field" style={{ display: "block" }}>選択肢（1行に1つ）
                        <textarea value={r.optionsText} rows={3} disabled={(r.target ?? "").startsWith("custom:")} onChange={(e) => patch(r.id, { optionsText: e.target.value })} />
                      </label>
                    )}
                    <label className="field" style={{ display: "block" }}>補足説明（任意）
                      <input value={r.help} maxLength={300} onChange={(e) => patch(r.id, { help: e.target.value })} />
                    </label>
                    <div className="spread">
                      <label className="row small" style={{ margin: 0 }}>
                        <input type="checkbox" checked={r.required || isName} disabled={isName} onChange={(e) => patch(r.id, { required: e.target.checked })} />必須
                      </label>
                      <span className="row">
                        <button type="button" className="btn-secondary btn-small" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`「${r.label}」を上へ`}>上へ</button>
                        <button type="button" className="btn-secondary btn-small" disabled={i === rows.length - 1} onClick={() => move(i, 1)} aria-label={`「${r.label}」を下へ`}>下へ</button>
                        <button type="button" className="btn-secondary btn-small" disabled={isName} title={isName ? "氏名の質問は削除できません" : undefined}
                          onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))} aria-label={`「${r.label}」を削除`}>削除</button>
                      </span>
                    </div>
                  </div>
                );
              })}
              <button type="button" className="btn-secondary" disabled={rows.length >= 50}
                onClick={() => setRows((rs) => [...rs, { id: newId(), label: "", type: "text", required: false, options: [], help: "", target: "attr", optionsText: "" }])}>
                質問を追加
              </button>

              <h3>個人情報の取り扱い</h3>
              <p className="small muted">回答者は、この文章に同意してから送信します。何のために使うかを、実際の使い方に合わせて書いてください。同意した文面は回答と一緒に記録します。</p>
              <textarea aria-label="個人情報の取り扱いの説明" value={privacy} maxLength={2000} rows={4} onChange={(e) => setPrivacy(e.target.value)} />

              <h3>受付の条件・送信後の表示</h3>
              <div className="fb-question-row">
                <label className="field">受付期限（日本時間・任意）<input type="datetime-local" value={closes} onChange={(e) => setCloses(e.target.value)} /></label>
                <label className="field">受付の上限（件数・任意）<input type="number" min={1} value={max} onChange={(e) => setMax(e.target.value)} /></label>
              </div>
              <label className="field" style={{ display: "block" }}>送信後に表示する文章（任意）
                <textarea value={success} maxLength={500} rows={2} onChange={(e) => setSuccess(e.target.value)} placeholder="お申し込みありがとうございました。…" />
              </label>
            </fieldset>

            {msg.error && <div className="notice notice-danger" role="alert">{msg.error}</div>}
            {msg.ok && <div className="notice notice-ok">{msg.ok}</div>}
            {admin ? (
              <div className="row">
                <button type="button" disabled={busy} onClick={() => save()}>{published ? "変更を保存（すぐ反映）" : "下書きを保存"}</button>
                {published
                  ? <button type="button" className="btn-secondary" disabled={busy} onClick={() => save(false)}>公開を停止</button>
                  : <button type="button" className="btn-secondary" disabled={busy} onClick={() => save(true)}>保存して公開</button>}
              </div>
            ) : <p className="notice notice-info small">フォームの変更は管理者のみ行えます。</p>}
          </div>
        </div>

        <aside className="card fb-preview" aria-label="プレビュー">
          <div className="small muted" style={{ marginBottom: 10 }}>プレビュー（回答者に見える画面）</div>
          <h3 className="pf-title" style={{ fontSize: 20 }}>{title || "（タイトル）"}</h3>
          {description && <p className="pf-desc">{description}</p>}
          <PublicFormFields questions={questions} disabled />
          <div className="pf-privacy">
            <div className="pf-label">個人情報の取り扱い</div>
            <p className="small" style={{ whiteSpace: "pre-wrap", margin: "4px 0 10px" }}>{privacy}</p>
            <label className="pf-choice"><input type="checkbox" disabled />上記に同意する<span className="pf-required">必須</span></label>
          </div>
          <button type="button" className="pf-submit" disabled>送信する</button>
        </aside>
      </div>
    </>
  );
}
