// 受け入れ条件
//   ・「完全に削除」で回答原文・メール送信記録・操作履歴の氏名まで消える。他の人の記録や別組織には触れない。管理者だけが実行できる
//   ・運営者のアクセス記録は追記のみで、組織の管理者が自組織の分だけ読める
//   ・CSV出力ファイルは24時間を過ぎたらワーカーの掃除対象になり、消した後はダウンロードできない
//   ・バックアップの実行記録が監視（ops_health）に出る
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { removeFolderDeep } from "@/lib/storage-cleanup";
import { admin, join, must, newOrg, newUser, type TestUser } from "./helpers";

let owner: TestUser;
let editor: TestUser;
let otherOwner: TestUser;
let org: string;
let otherOrg: string;
let conn: string;

async function submission(o: string, c: string, raw: Record<string, unknown>, personId: string | null, status = "linked") {
  return must(await admin.from("form_submissions").insert({
    organization_id: o, connection_id: c, dedupe_key: randomUUID(), raw, source: "csv", status, person_id: personId,
  }).select("id").single()).id as string;
}

beforeAll(async () => {
  owner = await newUser("dr-owner");
  editor = await newUser("dr-editor");
  otherOwner = await newUser("dr-other");
  org = await newOrg(owner);
  otherOrg = await newOrg(otherOwner, "別の団体");
  await join(org, owner, editor, "editor");
  conn = must(await owner.client.from("form_connections").insert({ organization_id: org, name: "CSV", kind: "csv", field_mapping: { メール: "email" } }).select("id").single()).id;
});

describe("人物の完全な削除（purge_person）", () => {
  it("回答原文・メール送信記録・操作履歴の氏名を消し、他の人の記録は残す", async () => {
    const target = must(await owner.client.rpc("create_person", { org, data: { full_name: "削除 花子", emails: ["Hanako@Example.org"] } })) as string;
    const merged = must(await owner.client.rpc("create_person", { org, data: { full_name: "削除花子", emails: ["hanako.old@example.org"] } })) as string;
    const other = must(await owner.client.rpc("create_person", { org, data: { full_name: "残る 太郎", emails: ["taro@example.org"] } })) as string;
    must(await owner.client.rpc("merge_people", { org, keep_id: target, merge_id: merged }));

    const linked = await submission(org, conn, { 名前: "削除 花子", メール: "hanako@example.org" }, target);
    const unlinked = await submission(org, conn, { 名前: "さくじょ", メール: "HANAKO.OLD@example.org" }, null, "needs_review");
    const othersSub = await submission(org, conn, { 名前: "残る 太郎", メール: "taro@example.org" }, other);
    // 別の人に紐づいた回答に同じアドレスが書かれていても消さない（家族の連絡先など）
    const mentionsButLinked = await submission(org, conn, { 名前: "残る 太郎", 緊急連絡先: "hanako@example.org" }, other);
    // 部分一致（hanako@ と ohanako@）や、メール以外の項目に書かれたアドレスでは本人とみなさない
    const lookalike = await submission(org, conn, { 名前: "似た人", メール: "ohanako@example.org" }, null, "needs_review");
    const lookalike2 = await submission(org, conn, { 名前: "似た人2", メール: "hanako@example.org.jp" }, null, "needs_review");
    const freeText = await submission(org, conn, { 名前: "紹介者", 備考: "hanako@example.org さんの紹介" }, null, "needs_review");
    const review = await submission(org, conn, { 名前: "どちらか" }, null, "needs_review");
    must(await admin.from("form_submissions").update({ candidate_person_ids: [target, other] }).eq("id", review));

    const campaign = must(await admin.from("email_campaigns").insert({ organization_id: org, name: "お知らせ" }).select("id").single()).id;
    must(await admin.from("email_recipients").insert([
      { organization_id: org, campaign_id: campaign, person_id: target, email: "hanako@example.org", name: "削除 花子", status: "sent" },
      { organization_id: org, campaign_id: campaign, person_id: other, email: "taro@example.org", name: "残る 太郎", status: "sent" },
    ]));

    // 編集者は実行できない
    expect((await editor.client.rpc("purge_person", { org, person: target })).error).not.toBeNull();
    // 別組織のオーナーも実行できない
    expect((await otherOwner.client.rpc("purge_person", { org, person: target })).error).not.toBeNull();

    const r = must(await owner.client.rpc("purge_person", { org, person: target })) as Record<string, number>;
    expect(r).toMatchObject({ submissions: 2, email_records: 1, merged_people: 1 });

    const subs = must(await admin.from("form_submissions").select("id, candidate_person_ids").in("id", [linked, unlinked, othersSub, mentionsButLinked, lookalike, lookalike2, freeText, review]));
    expect(subs.map((s) => s.id).sort()).toEqual([othersSub, mentionsButLinked, lookalike, lookalike2, freeText, review].sort());
    expect(subs.find((s) => s.id === review)!.candidate_person_ids).toEqual([other]);

    const recips = must(await admin.from("email_recipients").select("person_id, email, name").eq("campaign_id", campaign));
    expect(recips.find((x) => x.name === "残る 太郎")?.email).toBe("taro@example.org");
    const anon = recips.find((x) => x.name !== "残る 太郎")!;
    expect(anon.email).toMatch(/^deleted-.+@invalid\.invalid$/);
    expect(anon.name).toBeNull();

    expect(must(await admin.from("people").select("id").in("id", [target, merged]))).toEqual([]);
    expect(must(await admin.from("person_merge_history").select("id").eq("kept_person_id", target))).toEqual([]);

    const logs = must(await admin.from("audit_logs").select("action, target_id, detail").eq("organization_id", org));
    expect(JSON.stringify(logs)).not.toContain("花子");
    expect(logs.find((l) => l.action === "person.purge")?.detail).toMatchObject({ submissions: 2, email_records: 1 });
    expect(logs.some((l) => l.action === "person.delete" && l.target_id === target)).toBe(true);
    // 他の人の記録は残る
    expect(must(await admin.from("people").select("id").eq("id", other))).toHaveLength(1);
  });

  it("存在しない人物・別組織の人物は消せない", async () => {
    const theirs = must(await otherOwner.client.rpc("create_person", { org: otherOrg, data: { full_name: "別組織 次郎" } })) as string;
    expect((await owner.client.rpc("purge_person", { org, person: theirs })).error).not.toBeNull();
    expect((await owner.client.rpc("purge_person", { org: otherOrg, person: theirs })).error).not.toBeNull();
    expect(must(await admin.from("people").select("id").eq("id", theirs))).toHaveLength(1);
  });

  it("メール項目の対応づけをあとで変えても、過去の未紐付けの回答から本人の分だけを消す", async () => {
    const person = async (name: string, email: string) => must(await owner.client.rpc("create_person", { org, data: { full_name: name, emails: [email] } })) as string;
    const form = async (field_mapping: Record<string, string>) =>
      must(await owner.client.from("form_connections").insert({ organization_id: org, name: "変更あり", kind: "csv", field_mapping }).select("id").single()).id as string;
    const remap = async (id: string, field_mapping: Record<string, string>) =>
      must(await owner.client.from("form_connections").update({ field_mapping }).eq("id", id).select("id").single());
    const left = async (ids: string[]) => must(await admin.from("form_submissions").select("id").in("id", ids)).map((x) => x.id as string);

    // 質問名を「メール」→「メールアドレス」に変えた：古い回答も新しい回答も本人の分は消え、他人の分は残る
    const aki = await person("変更 アキ", "aki@example.org");
    const renamed = await form({ 氏名: "full_name", メール: "email" });
    const before = await submission(org, renamed, { 氏名: "変更 アキ", メール: " Aki@example.org " }, null, "needs_review");
    const beforeOther = await submission(org, renamed, { 氏名: "別人", メール: "aki2@example.org", 備考: "aki@example.org" }, null, "needs_review");
    await remap(renamed, { 氏名: "full_name", メールアドレス: "email" });
    const after = await submission(org, renamed, { 氏名: "変更 アキ", メールアドレス: "aki@example.org" }, null, "needs_review");
    // 関係のない変更をはさんでも、以前の項目名は忘れない
    must(await owner.client.from("form_connections").update({ name: "名前だけ変更" }).eq("id", renamed).select("id").single());
    must(await owner.client.rpc("purge_person", { org, person: aki }));
    expect(await left([before, beforeOther, after])).toEqual([beforeOther]);

    // 対応づけの誤りを直した（紹介者のメール → 本人のメール）：紹介者を消しても、紹介された別人の回答は残る
    const ref = await person("紹介 者", "ref@example.org");
    const self = await person("本人 ミオ", "mio@example.org");
    const fixed = await form({ 紹介者のメール: "email" });
    const introduced = await submission(org, fixed, { 紹介者のメール: "ref@example.org", 本人のメール: "mio@example.org" }, null, "needs_review");
    await remap(fixed, { 紹介者のメール: "ignore", 本人のメール: "email" });
    must(await owner.client.rpc("purge_person", { org, person: ref }));
    expect(await left([introduced])).toEqual([introduced]);
    must(await owner.client.rpc("purge_person", { org, person: self }));
    expect(await left([introduced])).toEqual([]);

    // 記録は利用者が書き換えられない
    expect((await owner.client.from("form_connections").update({ past_email_fields: [] }).eq("id", fixed)).error).not.toBeNull();
  });
});

describe("運営者のアクセス記録", () => {
  it("サービスロールの関数でだけ書け、組織の管理者が自組織の分を読める", async () => {
    const id = must(await admin.rpc("log_operator_access", {
      p_org: org, p_operator: "運営 担当", p_action: "mfa_reset", p_reason: "管理者からの依頼で解除", p_ticket: "REQ-1", p_detail: {},
    }));
    expect(typeof id).toBe("number");
    must(await admin.rpc("log_operator_access", { p_org: null, p_operator: "運営 担当", p_action: "backup", p_reason: "毎日のバックアップ", p_ticket: null, p_detail: {} }));

    const mine = must(await owner.client.from("operator_access_logs").select("action, reason, ticket").eq("organization_id", org));
    expect(mine).toEqual([{ action: "mfa_reset", reason: "管理者からの依頼で解除", ticket: "REQ-1" }]);
    // 組織をまたぐ記録（org なし）・別組織の記録は見えない。編集者も見えない
    expect(must(await owner.client.from("operator_access_logs").select("id").is("organization_id", null))).toEqual([]);
    expect(must(await otherOwner.client.from("operator_access_logs").select("id").eq("organization_id", org))).toEqual([]);
    expect(must(await editor.client.from("operator_access_logs").select("id"))).toEqual([]);
  });

  it("理由が短いものは記録できない。利用者は書けず、サービスロールでも書き換え・削除できない", async () => {
    expect((await admin.rpc("log_operator_access", { p_org: org, p_operator: "x", p_action: "view", p_reason: "短い", p_ticket: null, p_detail: {} })).error).not.toBeNull();
    expect((await owner.client.rpc("log_operator_access", { p_org: org, p_operator: "x", p_action: "view", p_reason: "自分で書き込む", p_ticket: null, p_detail: {} })).error).not.toBeNull();
    expect((await owner.client.from("operator_access_logs").insert({ organization_id: org, operator: "x", action: "view", reason: "自分で書き込む" })).error).not.toBeNull();
    expect((await admin.from("operator_access_logs").update({ reason: "書き換えた理由です" }).eq("organization_id", org)).error).not.toBeNull();
    expect((await admin.from("operator_access_logs").delete().eq("organization_id", org)).error).not.toBeNull();
    expect(must(await owner.client.from("operator_access_logs").select("reason").eq("organization_id", org))).toEqual([{ reason: "管理者からの依頼で解除" }]);
  });
});

describe("CSV出力ファイルの自動削除", () => {
  it("24時間を過ぎた出力が掃除対象になり、削除済みにするとパスが消える", async () => {
    const jid = must(await owner.client.rpc("request_people_export", { org, filters: {} })) as string;
    const path = `${org}/${jid}.csv`;
    must(await admin.from("jobs").update({ status: "succeeded", result: { path, rows: 3 }, finished_at: new Date(Date.now() - 2 * 3600e3).toISOString() }).eq("id", jid));
    let expired = must(await admin.rpc("worker_expired_exports", { max_rows: 500 })) as { job_id: string; path: string }[];
    expect(expired.map((e) => e.job_id)).not.toContain(jid);

    must(await admin.from("jobs").update({ finished_at: new Date(Date.now() - 25 * 3600e3).toISOString() }).eq("id", jid));
    expired = must(await admin.rpc("worker_expired_exports", { max_rows: 500 })) as { job_id: string; path: string }[];
    expect(expired).toContainEqual({ job_id: jid, path });
    const health = must(await admin.rpc("ops_health")) as { exports_pending_removal: number };
    expect(health.exports_pending_removal).toBeGreaterThanOrEqual(1);

    must(await admin.rpc("worker_mark_export_removed", { job: jid }));
    const job = must(await admin.from("jobs").select("result").eq("id", jid).single());
    expect(job.result).toMatchObject({ rows: 3 });
    expect(job.result).not.toHaveProperty("path");
    expect(job.result).toHaveProperty("removed_at");
    const again = must(await admin.rpc("worker_expired_exports", { max_rows: 500 })) as { job_id: string }[];
    expect(again.map((e) => e.job_id)).not.toContain(jid);
  });

  it("掃除の関数は利用者からは呼べない", async () => {
    expect((await owner.client.rpc("worker_expired_exports", { max_rows: 10 })).error).not.toBeNull();
    expect((await owner.client.rpc("worker_mark_export_removed", { job: randomUUID() })).error).not.toBeNull();
  });
});

describe("バックアップの実行記録", () => {
  it("記録すると ops_health に最終時刻と暗号化の有無が出る。利用者は記録できない", async () => {
    const sha = "a".repeat(64);
    expect((await owner.client.rpc("record_backup", { p_size: 1, p_sha256: sha, p_encrypted: true, p_copies: 1, p_host: "x" })).error).not.toBeNull();
    must(await admin.rpc("record_backup", { p_size: 1234, p_sha256: sha, p_encrypted: true, p_copies: 2, p_host: "test-mac" }));
    const h = must(await admin.rpc("ops_health")) as { backup_hours_since: number; backup_encrypted: boolean; backup_last_at: string };
    expect(h.backup_hours_since).toBe(0);
    expect(h.backup_encrypted).toBe(true);
    expect(Date.parse(h.backup_last_at)).toBeGreaterThan(Date.now() - 60e3);
    expect((await owner.client.from("backup_runs").select("id")).data ?? []).toEqual([]);
  });
});

describe("組織フォルダの削除（実際のストレージ）", () => {
  it("解析用画像のサブフォルダまで消え、他の組織のファイルは残る", async () => {
    const mine = randomUUID();
    const theirs = randomUUID();
    const bucket = admin.storage.from("photos");
    const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" });
    for (const p of [`${mine}/a.jpg`, `${mine}/analysis/a.jpg`, `${mine}/analysis/a-t0.jpg`, `${theirs}/keep.jpg`]) {
      must(await bucket.upload(p, blob, { contentType: "image/jpeg", upsert: true }));
    }
    expect(await removeFolderDeep(bucket, mine)).toBe(3);
    expect(must(await bucket.list(mine))).toEqual([]);
    expect(must(await bucket.list(`${mine}/analysis`))).toEqual([]);
    expect(must(await bucket.list(theirs)).map((f) => f.name)).toEqual(["keep.jpg"]);
    must(await bucket.remove([`${theirs}/keep.jpg`]));
  });
});
