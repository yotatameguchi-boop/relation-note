import Link from "next/link";
import { notFound } from "next/navigation";
import { requireMembership, can } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { env } from "@/lib/env";
import { TARGET_FIELDS } from "@/lib/csv";
import { Flash } from "@/components/ui";
import { CsvImporter } from "@/components/CsvImporter";
import { ConnectorPanel, CONNECTOR_LABEL } from "@/components/ConnectorPanel";
import { googleConfigured } from "@/lib/google";
import { AutoRefresh } from "@/components/AutoRefresh";
import { PublicFormBuilder } from "@/components/PublicFormBuilder";
import { StatusBadge } from "@/components/ui";
import { fmtDateTime } from "@/lib/format";
import type { Question } from "@/lib/publicForm";
import { correctPastEmailFields, deleteConnection, rotateSecret, updateConnection } from "../actions";

export default async function ConnectionPage({ params, searchParams }: {
  params: Promise<{ orgId: string; connId: string }>; searchParams: Promise<{ error?: string; ok?: string; secret?: string }>;
}) {
  const { orgId, connId } = await params;
  const sp = await searchParams;
  const m = await requireMembership(orgId, "editor");
  const supabase = await createClient();
  const { data: c } = await supabase.from("form_connections").select("*").eq("organization_id", orgId).eq("id", connId).maybeSingle();
  if (!c) notFound();
  const [{ data: events }, { data: tags }, { data: cfs }] = await Promise.all([
    supabase.from("events").select("id, title").eq("organization_id", orgId).order("starts_at", { ascending: false }).limit(100),
    supabase.from("tags").select("id, name").eq("organization_id", orgId).order("name"),
    supabase.from("custom_field_definitions").select("key, label, field_type, options").eq("organization_id", orgId).eq("entity", "person").eq("archived", false).order("position"),
  ]);
  const mapping = (c.field_mapping ?? {}) as Record<string, string>;
  const hosted = c.kind === "hosted";
  const [{ data: pf }, { data: responses, count: responseCount }] = hosted
    ? await Promise.all([
        supabase.from("public_forms").select("*").eq("organization_id", orgId).eq("connection_id", connId).maybeSingle(),
        supabase.from("form_submissions").select("id, raw, status, person_id, received_at", { count: "exact" }).eq("organization_id", orgId).eq("connection_id", connId).order("received_at", { ascending: false }).limit(50),
      ])
    : [{ data: null }, { data: null, count: null }];
  const nameLabel = ((pf?.questions ?? []) as Question[]).find((q) => q.target === "full_name")?.label;
  const isConnector = ["google_forms", "google_sheets", "typeform", "tally"].includes(c.kind);
  const { data: connStatus } = isConnector ? await supabase.rpc("connector_status", { conn: connId }) : { data: null };
  // 外部から読み込んだ項目名のうち、まだ対応表にないもの（選べるように一覧に出す）
  const discovered = ((c.provider_config?.columns ?? []) as string[]).filter((k) => !(k in mapping));
  const busy = (connStatus as { job?: { status: string } | null } | null)?.job && ["queued", "running"].includes((connStatus as { job: { status: string } }).job.status);
  const admin = can(m, "admin");
  // 受付時と今とで、メールとして扱う項目が違う未紐付けの回答
  const { data: emailDiff } = admin ? await supabase.rpc("correct_past_email_fields", { conn: connId, dry_run: true }) : { data: 0 };
  const hidden = (<><input type="hidden" name="orgId" value={orgId} /><input type="hidden" name="connId" value={connId} /></>);
  const targetOptions = (
    <>
      {TARGET_FIELDS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
      {(cfs ?? []).map((f) => <option key={f.key} value={`custom:${f.key}`}>追加項目：{f.label}</option>)}
    </>
  );

  return (
    <>
      {busy && <AutoRefresh seconds={5} />}
      <div className="spread"><h1>{c.name}</h1><Link href={`/orgs/${orgId}/forms`}>← 一覧</Link></div>
      <p className="small muted">{CONNECTOR_LABEL[c.kind] ?? c.kind}</p>
      <Flash sp={sp} />
      {sp.secret && !isConnector && (
        <div className="notice notice-ok">
          新しい送信用の秘密です。この画面を離れると二度と表示されません。外部フォーム側に設定してください：<br /><code>{sp.secret}</code>
        </div>
      )}

      {sp.secret && isConnector && (
        <div className="notice notice-ok">署名用の秘密です。この画面を離れると二度と表示されません。{c.kind === "typeform" ? "Typeform" : "Tally"} の Webhook 設定に入れてください：<br /><code>{sp.secret}</code></div>
      )}
      {isConnector && connStatus && (
        <ConnectorPanel orgId={orgId} c={c as never} status={connStatus as never} admin={admin} googleReady={googleConfigured()} />
      )}

      {hosted && pf && (
        <>
          <PublicFormBuilder orgId={orgId} connId={connId} admin={admin} url={`${env.appUrl}/f/${pf.slug}`} published={pf.is_published}
            customFields={(cfs ?? []) as { key: string; label: string; field_type: string; options: string[] }[]}
            initial={{ title: pf.title, description: pf.description, questions: pf.questions as Question[], privacy_note: pf.privacy_note, success_message: pf.success_message, closes_at: pf.closes_at, max_responses: pf.max_responses }} />
          <div className="card">
            <div className="spread">
              <h2 style={{ margin: 0 }}>届いた回答（{responseCount ?? 0}件）</h2>
              <Link href={`/orgs/${orgId}/review`} className="small">確認待ちの回答を見る</Link>
            </div>
            <p className="small muted">回答は1分ほどで人物に登録されます。同じ人か判断がつかない回答は「確認待ち」に入ります。</p>
            <div className="table-wrap">
              <table>
                <thead><tr><th>受信日時</th><th>氏名</th><th>状態</th></tr></thead>
                <tbody>
                  {!responses?.length && <tr><td colSpan={3} className="muted">まだ回答はありません。</td></tr>}
                  {(responses ?? []).map((r) => {
                    const name = (nameLabel && (r.raw as Record<string, string>)[nameLabel]) || "—";
                    return (
                      <tr key={r.id}>
                        <td className="small">{fmtDateTime(r.received_at)}</td>
                        <td>{r.person_id ? <Link href={`/orgs/${orgId}/people/${r.person_id}`}>{name}</Link> : name}</td>
                        <td><StatusBadge status={r.status} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {c.kind === "csv" && <CsvImporter orgId={orgId} connId={connId} savedMapping={mapping} canEditMapping={admin} customFields={cfs ?? []} />}

      {c.kind === "webhook" && (
        <div className="card">
          <h2 style={{ marginTop: 0 }}>外部フォームからの自動連携</h2>
          <p className="small">次のURLへ、回答ごとに JSON を POST してください。保存先の組織は接続設定から決まります。</p>
          <pre>{`POST ${env.appUrl}/api/forms/${connId}/webhook
Authorization: Bearer <送信用の秘密>
Content-Type: application/json

{ "response_id": "回答ID（二重登録防止）", "submitted_at": "2026-10-01T10:00:00+09:00",
  "answers": { "氏名": "山田 太郎", "メールアドレス": "taro@example.org" } }`}</pre>
          <p className="small muted">Googleフォームの場合は Apps Script の送信時トリガーから上記の形式で送れます。対応サービスは実際の利用状況に合わせて順次追加します。</p>
          {admin && (
            <form action={rotateSecret}>{hidden}<button className="btn-secondary">送信用の秘密を発行（再発行すると古い秘密は無効）</button></form>
          )}
        </div>
      )}

      <form action={updateConnection} className="card">
        {hidden}
        <h2 style={{ marginTop: 0 }}>{hosted ? "管理用の設定" : "設定と項目対応"}</h2>
        {!admin && <p className="notice notice-info small">設定の変更は管理者のみ行えます。</p>}
        <fieldset disabled={!admin} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="row" style={{ alignItems: "flex-end" }}>
            <label className="inline-field" style={{ flex: 1 }}>{hosted ? "管理用の名前（回答者には見えません）" : "名前"}<input name="name" defaultValue={c.name} required /></label>
            <div className="inline-field" style={{ flex: 1 }}>
              <label>申込先イベント（回答を「申込」として登録）</label>
              <select name="event_id" defaultValue={c.event_id ?? ""} aria-label="申込先イベント">
                <option value="">なし</option>
                {(events ?? []).map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
              </select>
            </div>
            {!hosted && <label className="row" style={{ margin: 0 }}><input type="checkbox" name="is_active" defaultChecked={c.is_active} />有効</label>}
          </div>
          {tags && tags.length > 0 && (
            <div className="field" style={{ marginTop: 10 }}>
              <label>この回答者に自動で付けるタグ</label>
              <div className="row">
                {tags.map((t) => (
                  <label key={t.id} className="tag" style={{ margin: 0 }}>
                    <input type="checkbox" name="default_tag_ids" value={t.id} defaultChecked={(c.default_tag_ids ?? []).includes(t.id)} />{t.name}
                  </label>
                ))}
              </div>
            </div>
          )}
          {!hosted && <>
          <h3>フォーム項目 → 共通項目</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>フォームの項目名</th><th>取り込み先</th></tr></thead>
              <tbody>
                {Object.keys(mapping).length === 0 && <tr><td colSpan={2} className="muted">未設定です（CSV取り込み時に自動で推測して保存できます）。</td></tr>}
                {Object.entries(mapping).map(([k, v]) => (
                  <tr key={k}>
                    <td>{k}</td>
                    <td>
                      <select name={`map:${k}`} defaultValue={v}>
                        {targetOptions}
                        <option value={`attr:${k}`}>その他の項目として保存</option>
                        {v.startsWith("attr:") && v !== `attr:${k}` && <option value={v}>{v}</option>}
                      </select>
                    </td>
                  </tr>
                ))}
                {discovered.map((k) => (
                  <tr key={`d-${k}`}>
                    <td>{k}<span className="badge" style={{ marginLeft: 6 }}>未設定</span></td>
                    <td>
                      <select name={`map:${k}`} defaultValue="">
                        <option value="">（取り込まない）</option>
                        {targetOptions}
                        <option value={`attr:${k}`}>その他の項目として保存</option>
                      </select>
                    </td>
                  </tr>
                ))}
                <tr>
                  <td><input name="new_column" placeholder="項目名を追加" /></td>
                  <td><select name="new_target" defaultValue="full_name">{targetOptions}</select></td>
                </tr>
              </tbody>
            </table>
          </div>
          </>}
          <button style={{ marginTop: 10 }}>保存</button>
        </fieldset>
      </form>

      {admin && Number(emailDiff ?? 0) > 0 && (
        <form action={correctPastEmailFields} className="card">
          {hidden}
          <h2 style={{ marginTop: 0 }}>過去の回答のメール項目</h2>
          <p className="small">
            まだ人物に紐づいていない過去の回答のうち {Number(emailDiff)}件は、メールとして扱う項目が今の対応づけと違うか、受付時の記録がありません。
            人物を完全に削除するときは、受付時の項目で本人の回答かどうかを判断します（記録がない回答は自動では消しません）。
          </p>
          <label className="row small" style={{ color: "var(--text)" }}>
            <input type="checkbox" name="confirm" required />
            過去の回答も、今の対応づけで扱ってよい（以前の設定が誤りだった場合など）
          </label>
          <p className="small muted">これから受け付ける回答の使い方を変えただけのときは、実行しないでください。別の人の回答を削除するおそれがあります。</p>
          <button className="btn-secondary btn-small">過去の回答を訂正</button>
        </form>
      )}

      {admin && (
        <form action={deleteConnection} className="card">
          {hidden}
          <p className="small muted">フォームを削除すると、このフォームの回答原文と取り込み履歴も削除されます（登録済みの人物は残ります）。</p>
          <button className="btn-danger btn-small">このフォームを削除</button>
        </form>
      )}
    </>
  );
}
