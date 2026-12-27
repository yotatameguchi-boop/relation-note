// 受け入れ条件
//   ・フォームの項目の対応づけを変えても、変更前に受け付けた回答は受付時の対応づけで人物に入る
//     （紐づけ・新規登録・上限で保留していた回答の再開・追加項目のどれでも）
//   ・受付時の対応づけが誤りだったときは、担当者が「今の項目対応で処理し直す」を選んだときだけ今の対応づけを使う
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { admin, must, newOrg, newUser, type TestUser } from "./helpers";

let owner: TestUser;
let org: string;
type Mapping = Record<string, string>;

const BEFORE: Mapping = { 氏名: "full_name", メール: "email", 予備: "attr:予備" };
const SWAPPED: Mapping = { 氏名: "full_name", メール: "attr:メール", 予備: "email" };

const person = async (name: string, email: string) =>
  must(await owner.client.rpc("create_person", { org, data: { full_name: name, emails: [email] } })) as string;
const form = async (field_mapping: Mapping) =>
  must(await owner.client.from("form_connections").insert({ organization_id: org, name: "対応づけ", kind: "csv", field_mapping }).select("id").single()).id as string;
const remap = async (id: string, field_mapping: Mapping) =>
  must(await owner.client.from("form_connections").update({ field_mapping }).eq("id", id).select("id").single());
const receive = async (c: string, raw: Record<string, string>) =>
  must(await admin.from("form_submissions").insert({
    organization_id: org, connection_id: c, dedupe_key: randomUUID(), raw, source: "csv", status: "pending",
  }).select("id").single()).id as string;
const apply = async (id: string) => must(await admin.rpc("apply_submission", { sub_id: id })) as string;
const resolve = async (id: string, action: string, target?: string) =>
  must(await owner.client.rpc("resolve_submission", { sub_id: id, action, target_person: target ?? null }));
const row = async (id: string) =>
  must(await admin.from("form_submissions").select("status, person_id, email_fields, candidate_person_ids").eq("id", id).single());
const emails = async (pid: string) =>
  must(await admin.from("person_contacts").select("value").eq("person_id", pid).eq("kind", "email")).map((x) => x.value as string).sort();
const get = async (pid: string) => must(await admin.from("people").select("full_name, attributes, custom_fields").eq("id", pid).single());

beforeAll(async () => {
  owner = await newUser("sm-owner");
  org = await newOrg(owner);
});

describe("対応づけを変えたあとの、変更前に受け付けた回答", () => {
  it("確認待ちを紐づけても、予備欄のアドレスを本人のメールにしない", async () => {
    const p = await person("紐づけ 新姓", "link@example.org");
    const f = await form(BEFORE);
    const s = await receive(f, { 氏名: "紐づけ 旧姓", メール: "link@example.org", 予備: "family@example.org" });
    expect(await apply(s)).toBe("needs_review");
    await remap(f, SWAPPED);
    await resolve(s, "link", p);
    expect(await emails(p)).toEqual(["link@example.org"]);
    expect((await get(p)).attributes).toMatchObject({ 予備: "family@example.org" });
  });

  it("別人として新しく登録しても、受付時のメールと氏名を使う（質問名を変えた場合も）", async () => {
    await person("新規 既存", "shared@example.org");
    const f = await form(BEFORE);
    const raw = { 氏名: "新規 別人", メール: "shared@example.org", 予備: "other@example.org" };
    const s1 = await receive(f, raw);
    const s2 = await receive(f, { ...raw, 氏名: "新規 別人2" });
    expect([await apply(s1), await apply(s2)]).toEqual(["needs_review", "needs_review"]);
    await remap(f, SWAPPED);
    await resolve(s1, "create");
    expect(await emails((await row(s1)).person_id)).toEqual(["shared@example.org"]);
    await remap(f, { お名前: "full_name", メールアドレス: "email" });
    await resolve(s2, "create");
    const pid = (await row(s2)).person_id;
    expect((await get(pid)).full_name).toBe("新規 別人2");
    expect(await emails(pid)).toEqual(["shared@example.org"]);
  });

  it("質問名を変えたあとに、メール未登録の人物へ紐づけてもメールが入る", async () => {
    const p = must(await owner.client.rpc("create_person", { org, data: { full_name: "改名 本人" } })) as string;
    const f = await form(BEFORE);
    const s = await receive(f, { 氏名: "改名 本人", メール: "rename@example.org", 予備: "rename-b@example.org" });
    expect(await apply(s)).toBe("needs_review");
    await remap(f, { 氏名: "full_name", 本人メール: "email", 予備: "attr:予備" });
    await resolve(s, "link", p);
    expect(await emails(p)).toEqual(["rename@example.org"]);
  });

  it("受付時の対応づけが分からない回答は、確認して処理し直すまで紐づけ・新規登録できない", async () => {
    const p = await person("不明 新姓", "legacy@example.org");
    const f = await form(BEFORE);
    const s = await receive(f, { 氏名: "不明 旧姓", メール: "legacy@example.org", 予備: "legacy-b@example.org" });
    expect(await apply(s)).toBe("needs_review");
    must(await admin.from("form_submissions").update({ field_mapping: null }).eq("id", s).select("id"));
    for (const [action, target] of [["link", p], ["create", null]] as const) {
      const { error } = await owner.client.rpc("resolve_submission", { sub_id: s, action, target_person: target });
      expect(error?.message).toBe("mapping_unknown");
    }
    expect(await emails(p)).toEqual(["legacy@example.org"]);
    expect(await row(s)).toMatchObject({ status: "needs_review", person_id: null });
    await resolve(s, "retry");
    await resolve(s, "link", p);
    expect(await emails(p)).toEqual(["legacy@example.org"]);
  });

  it("処理前だった回答も、受付時の対応づけで名寄せする", async () => {
    const p = await person("保留 本人", "held-a@example.org");
    const f = await form(BEFORE);
    const s = await receive(f, { 氏名: "保留 本人", メール: "held-a@example.org", 予備: "held-b@example.org" });
    await remap(f, SWAPPED);
    expect(await apply(s)).toBe("linked");
    expect((await row(s)).person_id).toBe(p);
    expect(await emails(p)).toEqual(["held-a@example.org"]);
  });

  it("追加項目も、受付時の対応づけで入れる", async () => {
    must(await owner.client.from("custom_field_definitions").insert([
      { organization_id: org, entity: "person", key: "nick", label: "呼び名", field_type: "text" },
      { organization_id: org, entity: "person", key: "job", label: "職業", field_type: "text" },
    ]).select("id"));
    const p = await person("項目 新姓", "custom@example.org");
    const f = await form({ 氏名: "full_name", メール: "email", 質問1: "custom:nick", 質問2: "custom:job" });
    const s = await receive(f, { 氏名: "項目 旧姓", メール: "custom@example.org", 質問1: "はな", 質問2: "看護師" });
    expect(await apply(s)).toBe("needs_review");
    await remap(f, { 氏名: "full_name", メール: "email", 質問1: "custom:job", 質問2: "custom:nick" });
    await resolve(s, "link", p);
    expect((await get(p)).custom_fields).toEqual({ nick: "はな", job: "看護師" });
  });

  it("氏名の対応が決まる前に保留した回答は、決まったあとの対応づけで処理する", async () => {
    const f = await form({ メール: "email" });
    const s = await receive(f, { 氏名: "途中 設定", メール: "ref@example.net", 本人メール: "self@example.net" });
    await remap(f, { 氏名: "full_name", メール: "ignore", 本人メール: "email" });
    expect(await apply(s)).toBe("created");
    const r = await row(s);
    expect(await emails(r.person_id)).toEqual(["self@example.net"]);
    expect(r.email_fields).toEqual(["本人メール"]); // 完全削除の判断も、処理に使った対応づけと揃う
  });

  describe("受付時の対応づけが誤りだったとき", () => {
    const WRONG: Mapping = { 氏名: "full_name", 紹介者: "email", 本人: "ignore" };
    const RIGHT: Mapping = { 氏名: "full_name", 紹介者: "ignore", 本人: "email" };

    it("処理し直すと今の対応づけで名寄せし直し、候補と記録も入れ替わる", async () => {
      const ref = await person("誤設定 紹介者", "w-ref@example.org");
      const self = await person("誤設定 本人", "w-self@example.org");
      const f = await form(WRONG);
      const s = await receive(f, { 氏名: "誤設定 旧姓", 紹介者: "w-ref@example.org", 本人: "w-self@example.org" });
      expect(await apply(s)).toBe("needs_review");
      expect((await row(s)).candidate_person_ids).toEqual([ref]);
      await remap(f, RIGHT);
      await resolve(s, "retry");
      expect(await row(s)).toMatchObject({ status: "needs_review", candidate_person_ids: [self], email_fields: ["本人"] });
      await resolve(s, "link", self);
      expect(await emails(self)).toEqual(["w-self@example.org"]);
    });

    it("管理者が過去の回答を訂正したあとは、紐づけにも今の対応づけを使う", async () => {
      const self = await person("訂正 本人", "c-self@example.org");
      const f = await form(WRONG);
      const s = await receive(f, { 氏名: "訂正 本人", 紹介者: "c-ref@example.org", 本人: "c-self@example.org" });
      expect(await apply(s)).toBe("needs_review"); // 氏名だけ一致
      await remap(f, RIGHT);
      expect(must(await owner.client.rpc("correct_past_email_fields", { conn: f }))).toBe(1);
      await resolve(s, "link", self);
      expect(await emails(self)).toEqual(["c-self@example.org"]);
    });
  });
});
