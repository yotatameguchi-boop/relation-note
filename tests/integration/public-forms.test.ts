// 受け入れ条件：ログインなしで回答でき、既存の名寄せの流れに入る／組織をまたげない／定義は管理者だけが変更できる
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { admin, drainJobs, join, must, newOrg, newUser, URL as SB_URL, type TestUser } from "./helpers";

let owner: TestUser;
let editor: TestUser;
let org: string;
let conn: string;
let slug: string;

const QUESTIONS = [
  { id: "name", label: "お名前", type: "text", required: true, options: [], help: "", target: "full_name" },
  { id: "mail", label: "メール", type: "email", required: true, options: [], help: "", target: "email" },
  { id: "why", label: "動機", type: "long_text", required: false, options: [], help: "", target: "attr" },
  { id: "tag", label: "参加区分", type: "select", required: false, options: ["一般", "学生"], help: "", target: "tags" },
];
const draft = (over: Record<string, unknown> = {}) => ({
  conn, p_title: "申し込み", p_description: "", p_questions: QUESTIONS, p_privacy_note: "受付のために使います。",
  p_success_message: "", p_closes_at: null, p_max_responses: null, ...over,
});
const submit = (s: string, answers: Record<string, string>, over: Record<string, unknown> = {}) =>
  admin.rpc("submit_public_form", { p_slug: s, p_answers: answers, p_nonce: randomUUID(), p_ip_hash: randomUUID(), ...over });
const status = async (s: string, answers: Record<string, string>, over: Record<string, unknown> = {}) =>
  (must(await submit(s, answers, over)) as { status: string }).status;

async function newForm(u: TestUser, o: string, publish = true, over: Record<string, unknown> = {}) {
  const c = must(await u.client.rpc("create_public_form", { org: o, p_name: "別のフォーム" })) as string;
  must(await u.client.rpc("save_public_form", { ...draft(over), conn: c }));
  if (publish) must(await u.client.rpc("set_public_form_published", { conn: c, publish: true }));
  const s = must(await u.client.from("public_forms").select("slug").eq("connection_id", c).single()).slug as string;
  return { conn: c, slug: s };
}

beforeAll(async () => {
  owner = await newUser("pf-owner");
  editor = await newUser("pf-editor");
  org = await newOrg(owner);
  await join(org, owner, editor, "editor");
  conn = must(await owner.client.rpc("create_public_form", { org, p_name: "ボランティア申し込み" })) as string;
  slug = must(await owner.client.from("public_forms").select("slug").eq("connection_id", conn).single()).slug as string;
});

describe("フォームの作成と公開", () => {
  it("作成直後は下書きで、回答を受け付けない", async () => {
    expect(must(await admin.rpc("get_public_form", { p_slug: slug }))).toMatchObject({ state: "unpublished", title: null, org_name: null });
    expect(await status(slug, { お名前: "公開前" })).toBe("unpublished");
  });
  it("編集者は定義を変更・公開できない", async () => {
    expect((await editor.client.rpc("save_public_form", draft())).error).not.toBeNull();
    expect((await editor.client.rpc("set_public_form_published", { conn, publish: true })).error).not.toBeNull();
    expect((await editor.client.rpc("create_public_form", { org, p_name: "x" })).error).not.toBeNull();
    // 表を直接書き換えることもできない
    await editor.client.from("public_forms").update({ is_published: true }).eq("connection_id", conn);
    await owner.client.from("public_forms").update({ is_published: true }).eq("connection_id", conn);
    expect(must(await owner.client.from("public_forms").select("is_published").eq("connection_id", conn).single()).is_published).toBe(false);
  });
  it("氏名の質問がない定義、自由入力をタグにする定義は保存できない", async () => {
    const noName = await owner.client.rpc("save_public_form", draft({ p_questions: QUESTIONS.slice(1) }));
    expect(noName.error?.hint).toContain("氏名");
    const freeTag = await owner.client.rpc("save_public_form", draft({ p_questions: [QUESTIONS[0], { ...QUESTIONS[2], target: "tags" }] }));
    expect(freeTag.error?.hint).toContain("登録先");
    const reserved = await owner.client.rpc("save_public_form", draft({ p_questions: [QUESTIONS[0], { ...QUESTIONS[2], label: "個人情報の取り扱いへの同意" }] }));
    expect(reserved.error?.hint).toContain("同じ質問文");
  });
  it("個人情報の取り扱いの説明がなければ公開できない", async () => {
    must(await owner.client.rpc("save_public_form", draft({ p_privacy_note: "" })));
    const r = await owner.client.rpc("set_public_form_published", { conn, publish: true });
    expect(r.error?.hint).toContain("個人情報");
  });
  it("保存すると項目の対応が質問から作られ、公開できる", async () => {
    must(await owner.client.rpc("save_public_form", draft()));
    must(await owner.client.rpc("set_public_form_published", { conn, publish: true }));
    const c = must(await owner.client.from("form_connections").select("kind, field_mapping").eq("id", conn).single());
    expect(c.kind).toBe("hosted");
    expect(c.field_mapping).toEqual({ お名前: "full_name", メール: "email", 動機: "attr:動機", 参加区分: "tags" });
  });
  it("公開画面には登録先や組織IDを渡さない", async () => {
    const f = must(await admin.rpc("get_public_form", { p_slug: slug })) as Record<string, unknown>;
    expect(f.state).toBe("open");
    const text = JSON.stringify(f);
    expect(text).not.toContain("full_name");
    expect(text).not.toContain(org);
    expect(text).not.toContain(conn);
  });
});

describe("回答の受け付け", () => {
  it("回答すると人物が作られ、タグと原文が残り、イベントの申込になる", async () => {
    const ev = must(await owner.client.from("events").insert({ organization_id: org, title: "清掃活動", starts_at: new Date().toISOString() }).select("id").single()).id as string;
    must(await owner.client.from("form_connections").update({ event_id: ev }).eq("id", conn));
    const raw = { お名前: "山田 花子", メール: "hanako@example.org", 動機: "地域のため", 参加区分: "学生", 個人情報の取り扱いへの同意: "同意する（受付のために使います。）" };
    expect(await status(slug, raw)).toBe("accepted");
    await drainJobs();
    const s = must(await owner.client.from("form_submissions").select("status, source, person_id, raw").eq("connection_id", conn).single());
    expect(s).toMatchObject({ status: "created", source: "public_form" });
    expect(s.raw).toMatchObject({ 個人情報の取り扱いへの同意: expect.stringContaining("同意する") });
    const p = must(await owner.client.from("people").select("full_name, attributes, person_contacts(value), person_tags(tags(name))").eq("id", s.person_id).single());
    expect(p.full_name).toBe("山田 花子");
    expect(p.attributes).toMatchObject({ 動機: "地域のため" });
    expect(p.person_contacts).toEqual([{ value: "hanako@example.org" }]);
    expect(JSON.stringify(p.person_tags)).toContain("学生");
    const { count } = await owner.client.from("event_participations").select("id", { count: "exact", head: true }).eq("event_id", ev).eq("person_id", s.person_id);
    expect(count).toBe(1);
    must(await owner.client.from("form_connections").update({ event_id: null }).eq("id", conn));
  });
  it("既存の人と一致しても無くても、回答者に返る結果は同じ（登録の有無が分からない）", async () => {
    const known = must(await submit(slug, { お名前: "山田 花子", メール: "hanako@example.org", 動機: "2回目" }));
    const unknown = must(await submit(slug, { お名前: "新規 太郎", メール: "new@example.org" }));
    expect(known).toEqual(unknown);
    await drainJobs();
  });
  it("同じ画面からの二重送信は1件になり、別の人の同じ内容は別の回答になる", async () => {
    const f = await newForm(owner, org);
    const a = { お名前: "二重 一郎", メール: "double@example.org" };
    const nonce = randomUUID();
    expect(await status(f.slug, a, { p_nonce: nonce })).toBe("accepted");
    expect(await status(f.slug, a, { p_nonce: nonce })).toBe("accepted");
    const { count } = await owner.client.from("form_submissions").select("id", { count: "exact", head: true }).eq("connection_id", f.conn);
    expect(count).toBe(1);
    expect(await status(f.slug, a)).toBe("accepted");
    const { count: c2 } = await owner.client.from("form_submissions").select("id", { count: "exact", head: true }).eq("connection_id", f.conn);
    expect(c2).toBe(2);
  });
  it("同じ送信元からの連続送信と、フォーム全体の上限を止める", async () => {
    const f = await newForm(owner, org);
    const ip = randomUUID();
    const send = (i: number) => status(f.slug, { お名前: `連続${i}` }, { p_ip_hash: ip, ip_limit: 2 });
    expect(await send(1)).toBe("accepted");
    expect(await send(2)).toBe("accepted");
    expect(await send(3)).toBe("rate_limited");
    expect(await status(f.slug, { お名前: "別の人" }, { ip_limit: 2 })).toBe("accepted");
    expect(await status(f.slug, { お名前: "さらに別" }, { form_daily_limit: 3 })).toBe("rate_limited");
    // 送信元は鍵付きハッシュのまま保存され、利用者からは読めない
    const hits = must(await admin.from("public_form_hits").select("ip_hash").eq("connection_id", f.conn));
    expect(hits.every((h: { ip_hash: string }) => !h.ip_hash.includes("."))).toBe(true);
    expect((await owner.client.from("public_form_hits").select("*")).error).not.toBeNull();
  });
  it("受付の上限に達したら止まる", async () => {
    const f = await newForm(owner, org, true, { p_max_responses: 1 });
    expect(await status(f.slug, { お名前: "1人目" })).toBe("accepted");
    expect(await status(f.slug, { お名前: "2人目" })).toBe("full");
    expect(must(await admin.rpc("get_public_form", { p_slug: f.slug }))).toMatchObject({ state: "full" });
  });
  it("期限を過ぎたら止まり、公開を止めても止まる", async () => {
    const past = await newForm(owner, org, true, { p_closes_at: new Date(Date.now() - 1000).toISOString() });
    expect(await status(past.slug, { お名前: "遅刻" })).toBe("closed");
    const f = await newForm(owner, org);
    must(await owner.client.rpc("set_public_form_published", { conn: f.conn, publish: false }));
    expect(await status(f.slug, { お名前: "停止後" })).toBe("unpublished");
  });
  it("利用が止まっている組織のフォームは受け付けない", async () => {
    const o2 = await newUser("pf-suspended");
    const org2 = await newOrg(o2);
    const f = await newForm(o2, org2);
    must(await admin.from("organizations").update({ status: "suspended" }).eq("id", org2));
    expect(await status(f.slug, { お名前: "停止中" })).toBe("suspended");
  });
  it("存在しないURLは見つからない", async () => {
    expect(must(await submit("0".repeat(24), { お名前: "x" }))).toEqual({ status: "not_found" });
    expect((await admin.rpc("get_public_form", { p_slug: "0".repeat(24) })).data).toBeNull();
  });
});

describe("権限の分離", () => {
  it("未ログインは表も関数も直接使えない（サーバー経由のみ）", async () => {
    const anon = createClient(SB_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
    expect((await anon.from("public_forms").select("*").limit(1)).error).not.toBeNull();
    expect((await anon.rpc("get_public_form", { p_slug: slug })).error).not.toBeNull();
    expect((await anon.rpc("submit_public_form", { p_slug: slug, p_answers: {}, p_nonce: "x", p_ip_hash: "x" })).error).not.toBeNull();
  });
  it("ログイン中のスタッフも受け付け用の関数を直接呼べない", async () => {
    expect((await owner.client.rpc("get_public_form", { p_slug: slug })).error).not.toBeNull();
    expect((await owner.client.rpc("submit_public_form", { p_slug: slug, p_answers: {}, p_nonce: "x", p_ip_hash: "x" })).error).not.toBeNull();
  });
  it("他の組織のフォームは読めず、変更もできない", async () => {
    const other = await newUser("pf-other");
    await newOrg(other);
    expect(must(await other.client.from("public_forms").select("connection_id").eq("connection_id", conn))).toEqual([]);
    expect((await other.client.rpc("save_public_form", draft())).error).not.toBeNull();
    expect((await other.client.rpc("set_public_form_published", { conn, publish: false })).error).not.toBeNull();
    expect((await other.client.rpc("create_public_form", { org, p_name: "x" })).error).not.toBeNull();
  });
  it("閲覧者は定義を読めない", async () => {
    const viewer = await newUser("pf-viewer");
    await join(org, owner, viewer, "viewer");
    expect(must(await viewer.client.from("public_forms").select("slug").eq("connection_id", conn))).toEqual([]);
  });
});
