// 運営者のアクセス記録（operator_access_logs）を書く。サービスロールで組織のデータに触れるスクリプトは、
// 作業の前にこれを呼ぶ。記録できなければ作業しない（記録のない閲覧・変更を作らないため）。
//   担当者名：OPERATOR_NAME（未設定なら git の user.name）
//   理由・依頼番号：コマンドライン引数 --reason "..." --ticket "..."
import { execFileSync } from "node:child_process";

export function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--(reason|ticket|org|action)(?:=(.*))?$/);
    if (m) flags[m[1]] = m[2] ?? argv[++i];
    else rest.push(argv[i]);
  }
  return { flags, rest };
}

export function operatorName() {
  if (process.env.OPERATOR_NAME?.trim()) return process.env.OPERATOR_NAME.trim();
  try {
    return execFileSync("git", ["config", "user.name"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

/** 記録して id を返す。reason が短すぎる・担当者が分からないときは例外 */
export async function logOperatorAccess(db, { org = null, action, reason, ticket = null, detail = {} }) {
  const operator = operatorName();
  if (!operator) throw new Error("担当者名が分かりません。OPERATOR_NAME を設定してください");
  if (!reason || reason.trim().length < 5) {
    throw new Error('理由を --reason "…" で5文字以上入力してください（例：--reason "〇〇団体の依頼で二段階認証を解除"）');
  }
  const { data, error } = await db.rpc("log_operator_access", {
    p_org: org, p_operator: operator, p_action: action, p_reason: reason, p_ticket: ticket, p_detail: detail,
  });
  if (error) throw new Error(`アクセス記録を書けませんでした（作業は中止します）：${error.message}`);
  return data;
}
