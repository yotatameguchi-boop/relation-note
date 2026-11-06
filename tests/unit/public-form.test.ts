import { describe, expect, it } from "vitest";
import { CONSENT_KEY, definitionProblems, fieldName, fitTarget, validateAnswers, type Question } from "@/lib/publicForm";

const q = (id: string, type: Question["type"], extra: Partial<Question> = {}): Question => ({ id, label: id, type, required: false, options: [], help: "", ...extra });
const fd = (vals: Record<string, string | string[]>) => ({
  get: (k: string) => { const v = vals[k]; return Array.isArray(v) ? v[0] ?? null : v ?? null; },
  getAll: (k: string) => { const v = vals[k]; return v === undefined ? [] : Array.isArray(v) ? v : [v]; },
});

describe("回答の検証", () => {
  it("必須が空ならエラー、任意が空なら項目を作らない", () => {
    const r = validateAnswers([q("a", "text", { required: true }), q("b", "text")], fd({ q_a: "  " }));
    expect(r.errors.a).toBeTruthy();
    expect(r.raw).toEqual({});
  });
  it("全角のメール・電話を半角にそろえ、形式違いは受け付けない", () => {
    const ok = validateAnswers([q("m", "email"), q("p", "phone")], fd({ q_m: "ｔａｒｏ＠ｅｘａｍｐｌｅ．ｏｒｇ", q_p: "０９０-１２３４-５６７８" }));
    expect(ok.raw).toEqual({ m: "taro@example.org", p: "090-1234-5678" });
    const ng = validateAnswers([q("m", "email"), q("p", "phone")], fd({ q_m: "taro@", q_p: "abc" }));
    expect(Object.keys(ng.errors)).toEqual(["m", "p"]);
    expect(ng.raw).toEqual({});
  });
  it("選択肢にない値は、画面を改変して送っても受け付けない", () => {
    const qs = [q("s", "select", { options: ["A", "B"] }), q("m", "multi_select", { options: ["X", "Y"] })];
    expect(validateAnswers(qs, fd({ q_s: "C", q_m: ["X", "勝手なタグ"] })).errors).toMatchObject({ s: expect.any(String), m: expect.any(String) });
    expect(validateAnswers(qs, fd({ q_s: "A", q_m: ["X", "Y", "X"] })).raw).toEqual({ s: "A", m: "X, Y" });
  });
  it("長すぎる文章、存在しない日付、数字以外を受け付けない", () => {
    const r = validateAnswers([q("t", "text"), q("l", "long_text"), q("d", "date"), q("n", "number")],
      fd({ q_t: "あ".repeat(201), q_l: "あ".repeat(5001), q_d: "2026-02-30", q_n: "abc" }));
    expect(Object.keys(r.errors).sort()).toEqual(["d", "l", "n", "t"]);
  });
  it("チェックは はい／いいえ で残し、必須なら入れるまで通さない", () => {
    expect(validateAnswers([q("c", "checkbox")], fd({})).raw).toEqual({ c: "いいえ" });
    expect(validateAnswers([q("c", "checkbox")], fd({ q_c: "on" })).raw).toEqual({ c: "はい" });
    expect(validateAnswers([q("c", "checkbox", { required: true })], fd({})).errors.c).toBeTruthy();
  });
  it("制御文字を取り除き、短い文章の改行は空白にする", () => {
    const r = validateAnswers([q("t", "text"), q("l", "long_text")], fd({ q_t: "山田\u0000\n太郎", q_l: "1行目\r\n2行目" }));
    expect(r.raw).toEqual({ t: "山田 太郎", l: "1行目\n2行目" });
  });
  it("定義にない項目は回答に入らない", () => {
    expect(validateAnswers([q("a", "text")], fd({ q_a: "x", q_other: "y", [CONSENT_KEY]: "z" })).raw).toEqual({ a: "x" });
  });
  it("入力欄の名前は質問IDから作る", () => expect(fieldName({ id: "abc" })).toBe("q_abc"));
});

describe("フォームの定義", () => {
  it("公開に必要なものが欠けていれば知らせる", () => {
    const problems = definitionProblems({ title: "", privacy_note: " ", questions: [q("a", "select", { label: "" })] });
    expect(problems.length).toBeGreaterThanOrEqual(4);
    expect(definitionProblems({ title: "t", privacy_note: "p", questions: [q("n", "text", { target: "full_name" })] })).toEqual([]);
  });
  it("種類を変えて登録先に合わなくなったら、回答として保存に戻す", () => {
    expect(fitTarget(q("a", "long_text", { target: "email" })).target).toBe("attr");
    expect(fitTarget(q("a", "email", { target: "email" })).target).toBe("email");
    expect(fitTarget(q("a", "select", { target: "tags" })).target).toBe("tags");
  });
});
