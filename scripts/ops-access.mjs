// 運営者用：Supabase の管理画面（Table Editor・SQL Editor など）で組織のデータを見る・直す前に、記録を残す。
// 管理画面での閲覧は自動では記録されないので、開く前に必ずこれを実行する（README「運営者のデータ閲覧」）。
// 記録は、その組織の「操作履歴 › 運営者によるアクセス」に表示される（運営者も書き換えられない）。
//   ENV_FILE=.env.remote node scripts/ops-access.mjs --org <組織ID> --action view --reason "…" [--ticket "…"]
//   --action：view（閲覧）／change（変更）／other
//   --org を省くと組織をまたぐ作業として記録する（組織の画面には出ない）
import { createClient } from "@supabase/supabase-js";
import { logOperatorAccess, operatorName, parseArgs } from "./lib/operator-log.mjs";

process.loadEnvFile(process.env.ENV_FILE ?? ".env.local");
const { flags } = parseArgs(process.argv.slice(2));
const action = flags.action ?? "view";
if (!["view", "change", "other"].includes(action)) throw new Error("--action は view / change / other のどれかです");
if (flags.org && !/^[0-9a-f-]{36}$/.test(flags.org)) throw new Error("--org には組織ID（UUID）を指定してください");
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const id = await logOperatorAccess(db, { org: flags.org ?? null, action, reason: flags.reason, ticket: flags.ticket, detail: { via: "dashboard" } });
console.log(`記録しました（#${id}・担当 ${operatorName()}）。作業が終わったら管理画面を閉じてください。`);
