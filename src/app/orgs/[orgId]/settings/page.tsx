import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getFeatures, requireMembership } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { toMessage } from "@/lib/errors";
import { removeFolderDeep } from "@/lib/storage-cleanup";
import { fmtBytes, nowMs } from "@/lib/format";
import { USAGE_LABEL, type Usage } from "@/lib/usage";
import { Flash, Meter } from "@/components/ui";

async function save(fd: FormData) {
  "use server";
  const orgId = String(fd.get("orgId"));
  const supabase = await createClient();
  const { error, count } = await supabase.from("organizations").update({
    name: String(fd.get("name") ?? "").trim(),
    relation_window_days: Number(fd.get("relation_window_days")),
    repeat_threshold: Number(fd.get("repeat_threshold")),
    photo_retention_days: Number(fd.get("photo_retention_days")),
    email_sender_info: String(fd.get("email_sender_info") ?? "").trim() || null,
  }, { count: "exact" }).eq("id", orgId);
  if (error || !count) redirect(`/orgs/${orgId}/settings?error=${encodeURIComponent(toMessage(error, "保存できませんでした（オーナーのみ変更できます）。"))}`);
  revalidatePath(`/orgs/${orgId}`, "layout");
  redirect(`/orgs/${orgId}/settings?ok=${encodeURIComponent("保存しました。")}`);
}

async function setRequireMfa(fd: FormData) {
  "use server";
  const orgId = String(fd.get("orgId"));
  const on = fd.get("on") === "1";
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_org_require_mfa", { org: orgId, required: on });
  if (error) redirect(`/orgs/${orgId}/settings?error=${encodeURIComponent(error.message === "mfa_required_self" ? "先にご自身の二段階認証を設定し、コードを入力してログインしてから必須にしてください。" : toMessage(error, "変更できませんでした（オーナーのみ）。"))}#security`);
  revalidatePath(`/orgs/${orgId}`, "layout");
  redirect(`/orgs/${orgId}/settings?ok=${encodeURIComponent(on ? "二段階認証を必須にしました。未設定のスタッフは、次に画面を開いたときに設定を求められます。" : "二段階認証の必須を解除しました。")}#security`);
}

async function setRetention(fd: FormData) {
  "use server";
  const orgId = String(fd.get("orgId"));
  const raw = String(fd.get("years") ?? "");
  const days = raw === "" ? null : Math.round(Number(raw) * 365);
  const back = (q: string) => redirect(`/orgs/${orgId}/settings?${q}#retention`);
  const supabase = await createClient();
  if (days !== null) {
    const { data: n, error } = await supabase.rpc("people_retention_preview", { org: orgId, days });
    if (error) back(`error=${encodeURIComponent(toMessage(error))}`);
    // 今すぐ削除の対象になる人がいるときは、人数を見てから確認してもらう
    if ((n ?? 0) > 0 && fd.get("confirm") !== String(days)) back(`retention_days=${days}&retention_count=${n}`);
  }
  const { error } = await supabase.rpc("set_people_retention", { org: orgId, days });
  if (error) back(`error=${encodeURIComponent(toMessage(error, "保存できませんでした（オーナーのみ変更できます）。"))}`);
  revalidatePath(`/orgs/${orgId}/settings`);
  back(`ok=${encodeURIComponent(days === null ? "人物の保存期間を「設定しない」にしました。自動では削除しません。" : `人物の保存期間を${days / 365}年にしました。毎日、最後の接点からこの期間を過ぎた人物を削除します。`)}`);
}

async function destroy(fd: FormData) {
  "use server";
  const orgId = String(fd.get("orgId"));
  const confirm = String(fd.get("confirm") ?? "");
  const supabase = await createClient();
  // オーナー確認と名前確認を先に（実際の削除はRPCが再確認する）
  const { data: isOwner } = await supabase.rpc("has_role", { org: orgId, min_role: "owner" });
  const { data: org } = await supabase.from("organizations").select("name").eq("id", orgId).maybeSingle();
  if (!isOwner || org?.name !== confirm) redirect(`/orgs/${orgId}/settings?error=${encodeURIComponent(isOwner ? "確認用の組織名が一致しません。" : "この操作を行う権限がありません。")}`);
  // 写真・解析用画像・出力ファイル（組織IDフォルダ配下をサブフォルダごと）を削除してから組織を削除。
  // ファイルを消せなかったときは組織も消さない（規約の「直ちに削除」を守るため、やり直せる状態で止める）
  const admin = createAdminClient();
  try {
    for (const bucket of ["photos", "exports"]) await removeFolderDeep(admin.storage.from(bucket), orgId);
  } catch (e) {
    console.error("delete organization: storage cleanup failed", (e as Error).message);
    redirect(`/orgs/${orgId}/settings?error=${encodeURIComponent("写真・出力ファイルの削除に失敗したため、組織は削除していません。時間をおいてもう一度お試しください。")}`);
  }
  const { error } = await supabase.rpc("delete_organization", { org: orgId, confirm_name: confirm });
  if (error) redirect(`/orgs/${orgId}/settings?error=${encodeURIComponent(toMessage(error))}`);
  redirect(`/orgs?ok=deleted`);
}

export default async function Settings({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<{ error?: string; ok?: string; retention_days?: string; retention_count?: string }> }) {
  const { orgId } = await params;
  const sp = await searchParams;
  const m = await requireMembership(orgId);
  const supabase = await createClient();
  const [{ data: org }, { data: usage }, { data: aal }] = await Promise.all([
    supabase.from("organizations").select("*, plans(*)").eq("id", orgId).single(),
    supabase.rpc("org_usage", { org: orgId }),
    supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
  ]);
  const isAdmin = m.role === "owner" || m.role === "admin";
  const { data: mfaStatus } = isAdmin ? await supabase.rpc("member_mfa_status", { org: orgId }) : { data: null };
  const statusRows = (mfaStatus ?? []) as { user_id: string; has_mfa: boolean }[];
  const { data: staff } = statusRows.length
    ? await supabase.from("users").select("id, display_name, email").in("id", statusRows.map((r) => r.user_id))
    : { data: [] as { id: string; display_name: string; email: string }[] };
  const u = usage as Usage;
  const features = await getFeatures(orgId);
  const { data: apiCalls } = await supabase.from("analysis_usage_records").select("provider, provider_calls, billable_units, created_at")
    .eq("organization_id", orgId).gte("created_at", new Date(nowMs() - 31 * 86400e3).toISOString());
  const calls = (apiCalls ?? []).reduce((s, r) => s + r.provider_calls, 0);
  const plan = org.plans as { name: string; monthly_price_jpy: number | null; yearly_price_jpy: number | null };
  const owner = m.role === "owner";
  return (
    <>
      <h1>組織設定・利用量</h1>
      <Flash sp={sp} />
      <div className="card">
        <div className="spread"><h2 style={{ margin: 0 }}>{plan.name}</h2>
          <span className="small muted">
            {plan.monthly_price_jpy ? `月払い ${plan.monthly_price_jpy.toLocaleString()}円／年払い ${plan.yearly_price_jpy?.toLocaleString()}円（税別）` : "個別契約"}
            {owner && <>・<a href={`/orgs/${orgId}/billing`}>料金・契約</a></>}
          </span>
        </div>
        <div className="grid grid-2" style={{ marginTop: 12 }}>
          {(Object.keys(USAGE_LABEL) as (keyof typeof USAGE_LABEL)[]).map((k) => (
            <Meter key={k} label={USAGE_LABEL[k]} used={u[k].used} limit={u[k].limit} format={k === "storage_bytes" ? fmtBytes : undefined} />
          ))}
        </div>
        <p className="small muted" style={{ marginTop: 12 }}>
          上限の8割で画面上でお知らせします。上限に達すると新規の登録・解析を停止し、既存データの閲覧・出力は引き続き行えます。
          追加利用はプラン変更のお申し込みで対応し、無断で追加請求することはありません。写真解析の枠は {u.period} の利用分です。
        </p>
      </div>

      {m.role !== "viewer" && (m.role === "owner" || m.role === "admin") && (
        <p><a className="btn btn-secondary" href={`/orgs/${orgId}/settings/fields`}>人物・企業の項目を設定する</a></p>
      )}
      <form action={setRetention} className="card" id="retention">
        <input type="hidden" name="orgId" value={orgId} />
        <h2 style={{ marginTop: 0 }}>人物の保存期間</h2>
        <p className="small muted">
          最後の接点（登録・更新・イベント参加・やりとりの記録・フォームの回答のうち最も新しいもの）から、設定した年数を過ぎた人物を毎日自動で完全に削除します。
          メールを送っただけでは接点に含めません。初期値は「設定しない」（自動では削除しない）です。個人情報を必要な期間だけ持つための設定で、規約・個人情報の取扱いで保存期間を定めている組織向けです。
        </p>
        {!owner && <p className="notice notice-info small">変更はオーナーのみ行えます。</p>}
        {owner && sp.retention_days && sp.retention_count && (
          <div className="notice notice-danger small">
            {Number(sp.retention_days) / 365}年にすると、今の時点で<strong>{Number(sp.retention_count).toLocaleString()}人</strong>が削除の対象になり、今夜（3時40分ごろ）から削除が始まります。削除した人物は元に戻せません。
            必要なら先に一括出力してください。よければ下の確認にチェックして、もう一度保存してください。
            <label className="row" style={{ marginTop: 6, color: "var(--text)" }}>
              <input type="checkbox" name="confirm" value={sp.retention_days} required />{Number(sp.retention_count).toLocaleString()}人が削除されることを確認しました
            </label>
          </div>
        )}
        <fieldset disabled={!owner} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="row" style={{ alignItems: "flex-end" }}>
            <label className="inline-field">保存期間
              <select name="years" defaultValue={sp.retention_days ? String(Number(sp.retention_days) / 365) : org.people_retention_days ? String(org.people_retention_days / 365) : ""}>
                <option value="">設定しない（自動で削除しない）</option>
                {[1, 2, 3, 5, 7, 10].map((y) => <option key={y} value={y}>最後の接点から{y}年</option>)}
              </select>
            </label>
            <button className="btn-secondary">保存</button>
          </div>
        </fieldset>
      </form>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>機能の有効化状況</h2>
        <table className="small"><tbody>
          <tr><th>組織間の連携・活動者データ共有</th><td>{features.partner_sharing ? <span className="badge badge-ok">有効</span> : <span className="badge">無効</span>}</td></tr>
          <tr><th>写真解析 v2（向きの補正・重複の整理・修正UI）</th><td>{features.photo_pipeline_v2 ? <span className="badge badge-ok">有効</span> : <span className="badge">無効</span>}</td></tr>
          <tr><th>写真の領域分割解析（評価中）</th><td>{features.photo_tiling ? <span className="badge badge-warn">有効（評価中）</span> : <span className="badge">無効</span>}</td></tr>
          {apiCalls && <tr><th>直近31日の外部API呼び出し（人物検出）</th><td>{calls}回（利用枠の「写真解析」枚数とは別に記録）</td></tr>}
        </tbody></table>
        <p className="small muted">機能の有効化は運営側で行います。実データで使う前に検証用の組織で確認します。</p>
      </div>

      <form action={save} className="card">
        <input type="hidden" name="orgId" value={orgId} />
        <h2 style={{ marginTop: 0 }}>組織設定</h2>
        {!owner && <p className="notice notice-info small">変更はオーナーのみ行えます。</p>}
        <fieldset disabled={!owner} style={{ border: 0, padding: 0, margin: 0 }}>
          <label className="field">組織名<input name="name" defaultValue={org.name} required /></label>
          <h3>「関係人口」の定義</h3>
          <div className="row">
            <label className="inline-field">対象期間（日）：この期間に参加・応募した人物を関係人口とする<input type="number" name="relation_window_days" min={1} max={3650} defaultValue={org.relation_window_days} /></label>
            <label className="inline-field">継続参加とみなす参加回数<input type="number" name="repeat_threshold" min={2} max={100} defaultValue={org.repeat_threshold} /></label>
          </div>
          <h3>写真</h3>
          <label className="inline-field">写真の保存期間（日）：過ぎると画像を削除（人数の記録は残す）<input type="number" name="photo_retention_days" min={1} max={3650} defaultValue={org.photo_retention_days} /></label>
          <h3>メール配信</h3>
          <label className="field">送信者情報（住所または連絡先。一斉配信メールの末尾に表示します）
            <textarea name="email_sender_info" defaultValue={org.email_sender_info ?? ""} maxLength={500} style={{ minHeight: 60 }} placeholder="例：〒000-0000 東京都○○区… ／ お問い合わせ：info@example.org" />
          </label>
          <div style={{ marginTop: 12 }}><button>保存</button></div>
        </fieldset>
      </form>

      <section className="card" id="security">
        <h2 style={{ marginTop: 0 }}>セキュリティ</h2>
        <div className="spread">
          <div>
            <strong>二段階認証を必須にする</strong>
            <div className="small muted">オン にすると、この組織のスタッフは二段階認証（認証アプリのコード）を済ませたログインでしか、この組織のデータを見られなくなります。画面だけでなくデータベースの権限判定でも強制します。</div>
          </div>
          {org.require_mfa ? <span className="badge badge-ok">必須</span> : <span className="badge">任意</span>}
        </div>
        {owner && (
          <form action={setRequireMfa} className="row" style={{ marginTop: 10 }}>
            <input type="hidden" name="orgId" value={orgId} />
            <input type="hidden" name="on" value={org.require_mfa ? "0" : "1"} />
            <button className={org.require_mfa ? "btn-secondary" : ""} disabled={!org.require_mfa && aal?.currentLevel !== "aal2"}>
              {org.require_mfa ? "必須を解除する" : "必須にする"}
            </button>
            {!org.require_mfa && aal?.currentLevel !== "aal2" && (
              <span className="small muted">必須にするには、先に<Link href="/account#mfa">ご自身の二段階認証を設定</Link>し、コードを入力してログインしてください。</span>
            )}
          </form>
        )}
        {isAdmin && statusRows.length > 0 && (
          <details style={{ marginTop: 12 }}>
            <summary className="small">スタッフの設定状況（未設定 {statusRows.filter((r) => !r.has_mfa).length}人 / {statusRows.length}人）</summary>
            <table className="small" style={{ marginTop: 8 }}><tbody>
              {statusRows.map((r) => {
                const u = (staff ?? []).find((x) => x.id === r.user_id);
                return <tr key={r.user_id}><td>{u?.display_name ?? "—"}</td><td className="muted">{u?.email}</td><td>{r.has_mfa ? <span className="badge badge-ok">設定済み</span> : <span className="badge badge-warn">未設定</span>}</td></tr>;
              })}
            </tbody></table>
          </details>
        )}
        <p className="small muted" style={{ marginBottom: 0 }}>パスワードは10文字以上・英字と数字の両方を含むものだけを受け付けます。ログインの試行が続くと一時的に受け付けを止めます。</p>
      </section>

      {owner && (
        <form action={destroy} className="card" style={{ borderColor: "var(--danger)" }}>
          <input type="hidden" name="orgId" value={orgId} />
          <h2 style={{ marginTop: 0, color: "var(--danger)" }}>組織の削除</h2>
          <p className="small">人物・回答・イベント・写真を含むすべてのデータを削除します。元に戻せません。必要なデータは先に出力してください。</p>
          <div className="row">
            <input name="confirm" placeholder={`確認のため「${org.name}」と入力`} required style={{ flex: 1 }} />
            <button className="btn-danger">削除する</button>
          </div>
        </form>
      )}
    </>
  );
}
