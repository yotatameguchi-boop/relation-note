// 運営者用：認証アプリの端末をすべて失ったスタッフの二段階認証を解除する。
// 必ず本人確認（組織の管理者からの依頼＋本人への連絡）を済ませてから実行する。
// 実行すると、そのスタッフが所属する各組織の「操作履歴 › 運営者によるアクセス」に記録が残る。
//   ENV_FILE=.env.remote node scripts/reset-mfa.mjs <メールアドレス> --reason "…" [--ticket "…"]
import { createClient } from "@supabase/supabase-js";
import { logOperatorAccess, parseArgs } from "./lib/operator-log.mjs";

process.loadEnvFile(process.env.ENV_FILE ?? ".env.local");
const { flags, rest } = parseArgs(process.argv.slice(2));
const email = (rest[0] ?? "").toLowerCase();
if (!email.includes("@")) throw new Error('usage: reset-mfa.mjs <email> --reason "…" [--ticket "…"]');
const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const { data: u } = await admin.from("users").select("id").eq("email", email).maybeSingle();
if (!u) throw new Error("そのメールアドレスのスタッフはいません");
const { data: memberships, error: mErr } = await admin.from("memberships").select("organization_id").eq("user_id", u.id);
if (mErr) throw mErr;
// 記録を先に書く（記録できなければ解除しない）。所属がなければ組織をまたぐ記録として残す
for (const org of memberships?.length ? memberships.map((m) => m.organization_id) : [null]) {
  await logOperatorAccess(admin, { org, action: "mfa_reset", reason: flags.reason, ticket: flags.ticket, detail: { user_id: u.id } });
}
const { data } = await admin.auth.admin.mfa.listFactors({ userId: u.id });
for (const f of data?.factors ?? []) {
  const { error } = await admin.auth.admin.mfa.deleteFactor({ userId: u.id, id: f.id });
  if (error) throw error;
}
console.log(`${email}：${data?.factors?.length ?? 0}件の認証アプリを解除しました。次のログインで設定し直してもらってください。`);
