// 申し込みフォームの質問の定義と、回答の検証（サーバー・ブラウザ両方から使う純粋な関数）

export type QuestionType = "text" | "long_text" | "email" | "phone" | "number" | "date" | "select" | "multi_select" | "checkbox";

export type Question = {
  id: string; label: string; type: QuestionType; required: boolean; options: string[]; help: string;
  target?: string; // 登録先（公開画面には渡さない）
};

export const QUESTION_TYPE_LABEL: Record<QuestionType, string> = {
  text: "短い文章", long_text: "長い文章", email: "メールアドレス", phone: "電話番号", number: "数値", date: "日付",
  select: "選択肢から1つ", multi_select: "選択肢から複数", checkbox: "チェック（はい／いいえ）",
};

/** 登録先と、その登録先に使える質問の種類（DB の normalize_public_questions と同じ条件） */
export const QUESTION_TARGETS: { value: string; label: string; types: QuestionType[] | null }[] = [
  { value: "attr", label: "回答として保存", types: null },
  { value: "full_name", label: "氏名", types: ["text"] },
  { value: "full_name_kana", label: "ふりがな", types: ["text"] },
  { value: "email", label: "メールアドレス", types: ["email"] },
  { value: "phone", label: "電話番号", types: ["phone"] },
  { value: "region", label: "居住地域", types: ["text", "select"] },
  { value: "note", label: "備考", types: ["text", "long_text"] },
  { value: "tags", label: "タグ", types: ["select", "multi_select"] },
];

export const CONSENT_KEY = "個人情報の取り扱いへの同意";
export const HONEYPOT_FIELD = "contact_url_confirm";
const TEXT_MAX = 200;
const LONG_TEXT_MAX = 5000;

export type AnswerValues = Record<string, string | string[]>;
export type AnswerResult = { raw: Record<string, string>; errors: Record<string, string>; values: AnswerValues };

export const fieldName = (q: Pick<Question, "id">) => `q_${q.id}`;

// 制御文字を除く（改行とタブは残す）
const clean = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n").trim();

const isRealDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

/**
 * フォームの入力を検証し、回答原文（項目名は質問文、値はすべて文字列）を作る。
 * 公開画面からの入力は信用しない：選択肢にない値、長すぎる値、形式の違う値は受け付けない。
 */
export function validateAnswers(questions: Question[], fd: { get(k: string): unknown; getAll(k: string): unknown[] }): AnswerResult {
  const raw: Record<string, string> = {};
  const errors: Record<string, string> = {};
  const values: AnswerValues = {};
  for (const q of questions) {
    const name = fieldName(q);
    if (q.type === "multi_select") {
      const picked = [...new Set(fd.getAll(name).map((v) => String(v)))];
      values[q.id] = picked;
      if (picked.some((p) => !q.options.includes(p))) errors[q.id] = "選択肢から選んでください。";
      else if (!picked.length && q.required) errors[q.id] = "1つ以上選んでください。";
      else if (picked.length) raw[q.label] = picked.join(", ");
      continue;
    }
    if (q.type === "checkbox") {
      const on = fd.get(name) === "on";
      values[q.id] = on ? "on" : "";
      if (!on && q.required) errors[q.id] = "チェックを入れてください。";
      raw[q.label] = on ? "はい" : "いいえ";
      continue;
    }
    const given = fd.get(name);
    let v = clean(typeof given === "string" ? given : "");
    values[q.id] = v.slice(0, LONG_TEXT_MAX);
    if (!v) {
      if (q.required) errors[q.id] = q.type === "select" ? "選んでください。" : "入力してください。";
      continue;
    }
    if (q.type !== "long_text") v = v.replace(/\s*\n\s*/g, " ");
    if (q.type === "email") {
      v = v.normalize("NFKC");
      if (v.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) errors[q.id] = "メールアドレスの形式が正しくありません。";
    } else if (q.type === "phone") {
      v = v.normalize("NFKC");
      if (!/^\+?[0-9()\- ]{6,24}$/.test(v) || v.replace(/\D/g, "").length < 6) errors[q.id] = "電話番号の形式が正しくありません。";
    } else if (q.type === "number") {
      v = v.normalize("NFKC").replace(/,/g, "");
      if (!/^-?\d{1,15}(\.\d{1,6})?$/.test(v)) errors[q.id] = "数字で入力してください。";
    } else if (q.type === "date") {
      if (!isRealDate(v)) errors[q.id] = "日付を正しく入力してください。";
    } else if (q.type === "select") {
      if (!q.options.includes(v)) errors[q.id] = "選択肢から選んでください。";
    } else if (v.length > (q.type === "long_text" ? LONG_TEXT_MAX : TEXT_MAX)) {
      errors[q.id] = `${q.type === "long_text" ? LONG_TEXT_MAX : TEXT_MAX}文字以内で入力してください。`;
    }
    if (!errors[q.id]) raw[q.label] = v;
  }
  return { raw, errors, values };
}

/** 公開前の確認（DB でも同じ条件を確かめる。画面で先に分かりやすく伝えるためのもの） */
export function definitionProblems(d: { title: string; privacy_note: string; questions: Question[] }): string[] {
  const out: string[] = [];
  if (!d.title.trim()) out.push("フォームのタイトルを入力してください。");
  if (!d.privacy_note.trim()) out.push("個人情報の取り扱いの説明を入力してください。");
  if (d.questions.filter((q) => q.target === "full_name").length !== 1) out.push("「氏名」に登録する質問を1つ入れてください。");
  const labels = d.questions.map((q) => q.label.trim());
  if (labels.some((l) => !l)) out.push("質問文が空の質問があります。");
  if (new Set(labels).size !== labels.length) out.push("同じ質問文が重なっています。");
  for (const q of d.questions) {
    if ((q.type === "select" || q.type === "multi_select") && !q.options.length) out.push(`「${q.label || "（無題）"}」の選択肢を入力してください。`);
  }
  return out;
}

/** 種類を変えた質問でも、登録先の条件を満たすように直す */
export function fitTarget(q: Question): Question {
  const t = q.target ?? "attr";
  if (t.startsWith("custom:")) return q;
  const def = QUESTION_TARGETS.find((x) => x.value === t);
  if (def?.types && !def.types.includes(q.type)) return { ...q, target: "attr" };
  return q;
}
