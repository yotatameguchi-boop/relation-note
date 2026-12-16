// 本人1人分のデータ（export_person_data の戻り値）を、印刷できるHTMLにする。
// 値はすべてエスケープし、スクリプトは含めない。

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const DISCLOSURE_SECTION_LABEL: Record<string, string> = {
  organization: "組織", person: "基本情報", contacts: "連絡先", tags: "タグ", custom_fields: "追加項目",
  sensitive_fields: "要配慮の項目", notes: "メモ", participations: "イベント参加", interactions: "やりとり",
  tasks: "タスク", companies: "所属企業", form_submissions: "応募・申し込みの回答", emails: "メール送信記録",
  email_optout: "メール配信停止", sharing: "組織間共有", merged_records: "統合した重複データ",
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const fmtJst = (s: string) => new Date(s).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

function scalar(v: unknown): string {
  if (v == null || v === "") return "—";
  if (typeof v === "string" && ISO.test(v) && !Number.isNaN(Date.parse(v))) return esc(fmtJst(v));
  if (typeof v === "boolean") return v ? "はい" : "いいえ";
  if (typeof v === "object") return esc(JSON.stringify(v));
  return esc(String(v));
}

function renderValue(v: unknown, depth = 0): string {
  if (Array.isArray(v)) {
    if (!v.length) return `<p class="muted">（なし）</p>`;
    if (v.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
      const cols = [...new Set(v.flatMap((x) => Object.keys(x as object)))];
      return `<table><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${
        v.map((r) => `<tr>${cols.map((c) => `<td>${depth < 2 ? cell((r as Record<string, unknown>)[c], depth + 1) : scalar((r as Record<string, unknown>)[c])}</td>`).join("")}</tr>`).join("")
      }</tbody></table>`;
    }
    return `<p>${v.map(scalar).join("、")}</p>`;
  }
  if (v && typeof v === "object") {
    const entries = Object.entries(v);
    if (!entries.length) return `<p class="muted">（なし）</p>`;
    return `<table><tbody>${entries.map(([k, x]) => `<tr><th>${esc(k)}</th><td>${depth < 2 ? cell(x, depth + 1) : scalar(x)}</td></tr>`).join("")}</tbody></table>`;
  }
  return `<p>${scalar(v)}</p>`;
}

function cell(v: unknown, depth: number) {
  return v && typeof v === "object" ? renderValue(v, depth) : scalar(v);
}

export function disclosureHtml(data: Record<string, unknown>): string {
  // DB の jsonb はキーの順序を保たないので、決まった順に並べる（知らないキーは最後）
  const order = Object.keys(DISCLOSURE_SECTION_LABEL);
  const rank = (k: string) => (order.includes(k) ? order.indexOf(k) : order.length);
  const sections = Object.entries(data).filter(([k]) => k !== "exported_at" && k !== "organization")
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([k, v]) => `<section><h2>${esc(DISCLOSURE_SECTION_LABEL[k] ?? k)}</h2>${renderValue(v)}</section>`).join("\n");
  const org = typeof data.organization === "string" ? data.organization : "";
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>保有個人データの開示</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;color:#111;max-width:960px;margin:24px auto;padding:0 16px;font-size:14px;line-height:1.6}
h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;border-bottom:2px solid #1e3a5f;padding-bottom:2px;margin-top:28px}
table{border-collapse:collapse;width:100%;margin:6px 0}th,td{border:1px solid #ccd;padding:4px 6px;text-align:left;vertical-align:top;word-break:break-word}
th{background:#f1f4f8;font-weight:600;white-space:nowrap}td table{margin:0}.muted{color:#667}
@media print{body{margin:0;max-width:none}section{break-inside:avoid-page}}
</style></head><body>
<h1>保有個人データの開示</h1>
<p class="muted">${esc(org)}／出力日時 ${scalar(data.exported_at)}</p>
<p class="muted">この書面は、上記の組織が RelationNote に保存している、あなたに関する情報をまとめたものです。</p>
${sections}
</body></html>`;
}
