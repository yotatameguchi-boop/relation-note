// 受け入れ条件（データ管理の第2段）
//   ・要配慮の項目は「要配慮情報の閲覧」権限を持つ人だけが読み書きでき、一括出力にも権限があるときだけ入る
//   ・本人1人分のデータを、管理者が1回の操作で出力でき、出力は操作履歴に残る
//   ・人物の保存期間は組織が選んだときだけ働き、最後の接点から期間を過ぎた人物だけを消す
//   ・契約切れで停止した組織は、30日前・7日前の予告メールの送信と、7日前の予告の送信から7日の猶予を経て、90日後に削除される。
//     予告が届いていなければ消さない。再開すれば止まり、削除を始めた後は再開と競合しない
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { orgDeletionDue, type OrgBilling } from "@/lib/billing";
import { admin, join, must, newOrg, newUser, type TestUser } from "./helpers";

const DB_URL = process.env.SUPABASE_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:55622/postgres";
/** トリガーを通さずに日時を過去にずらす（テスト専用） */
function sql(q: string) {
  return execFileSync("psql", [DB_URL, "-v", "ON_ERROR_STOP=1", "-Atq"], { input: `set session_replication_role = replica;\n${q}` }).toString().trim();
}

let owner: TestUser;
let adminNoSens: TestUser;
let editorSens: TestUser;
let editor: TestUser;
let org: string;

// 削除した組織・取り消したジョブのキューのメッセージを片付ける（後続のテストの drainJobs が空振りしないように）
afterAll(async () => {
  for (let i = 0; i < 5; i++) {
    const got = must(await admin.rpc("worker_claim", { batch_size: 50, visibility_seconds: 30 })) as { job_id: string; msg_id: number }[];
    for (const j of got) must(await admin.rpc("worker_complete", { job: j.job_id, msg: j.msg_id, job_result: {} }));
  }
});

beforeAll(async () => {
  owner = await newUser("dr2-owner");
  adminNoSens = await newUser("dr2-admin");
  editorSens = await newUser("dr2-editor-sens");
  editor = await newUser("dr2-editor");
  org = await newOrg(owner);
  await join(org, owner, adminNoSens, "admin", ["bulk_export"]);
  await join(org, owner, editorSens, "editor", ["view_sensitive"]);
  await join(org, owner, editor, "editor");
});

describe("要配慮の項目", () => {
  let person: string;
  let healthDef: string;

  beforeAll(async () => {
    must(await owner.client.from("custom_field_definitions").insert([
      { organization_id: org, entity: "person", key: "member_no", label: "会員番号", field_type: "text", position: 1, sensitive: false },
      { organization_id: org, entity: "person", key: "allergy", label: "アレルギー", field_type: "text", position: 2, sensitive: true },
      { organization_id: org, entity: "person", key: "health", label: "健康状態", field_type: "text", position: 3, sensitive: false },
    ]));
    healthDef = must(await admin.from("custom_field_definitions").select("id").eq("organization_id", org).eq("key", "health").single()).id;
    person = must(await owner.client.rpc("create_person", { org, data: { full_name: "要配慮 太郎" } })) as string;
  });

  it("企業の項目は要配慮にできない", async () => {
    const { error } = await owner.client.from("custom_field_definitions").insert({ organization_id: org, entity: "company", key: "x", label: "X", field_type: "text", position: 9, sensitive: true });
    expect(error).not.toBeNull();
  });

  it("権限のある人は保存でき、値は別の表に入る。通常の項目には残らない", async () => {
    must(await editorSens.client.rpc("set_custom_fields", { p_entity: "person", record_id: person, vals: { member_no: "A-1", allergy: "そば" } }));
    const row = must(await admin.from("people").select("custom_fields").eq("id", person).single());
    expect(row.custom_fields).toEqual({ member_no: "A-1" });
    const s = must(await editorSens.client.from("person_sensitive_fields").select("vals").eq("person_id", person).single());
    expect(s.vals).toEqual({ allergy: "そば" });
  });

  it("権限のない人は読めず、書けない（管理者でも）。通常の項目は書ける", async () => {
    expect(must(await editor.client.from("person_sensitive_fields").select("vals").eq("person_id", person))).toEqual([]);
    expect(must(await adminNoSens.client.from("person_sensitive_fields").select("vals").eq("person_id", person))).toEqual([]);
    expect((await editor.client.rpc("set_custom_fields", { p_entity: "person", record_id: person, vals: { allergy: "なし" } })).error).not.toBeNull();
    must(await editor.client.rpc("set_custom_fields", { p_entity: "person", record_id: person, vals: { member_no: "A-2" } }));
    // 表を直接書き換えることもできない
    expect((await editorSens.client.from("person_sensitive_fields").update({ vals: {} }).eq("person_id", person).select()).data ?? []).toEqual([]);
    expect(must(await admin.from("person_sensitive_fields").select("vals").eq("person_id", person).single()).vals).toEqual({ allergy: "そば" });
  });

  it("あとから要配慮にすると入力済みの値も移り、外すと戻る。切り替えは管理者かつ閲覧権限が必要", async () => {
    must(await owner.client.rpc("set_custom_fields", { p_entity: "person", record_id: person, vals: { health: "通院中" } }));
    // sensitive 列は直接は変えられない
    const direct = await owner.client.from("custom_field_definitions").update({ sensitive: true }).eq("id", healthDef);
    expect(direct.error).not.toBeNull();
    expect((await adminNoSens.client.rpc("set_custom_field_sensitive", { def: healthDef, on_off: true })).error).not.toBeNull();
    expect((await editorSens.client.rpc("set_custom_field_sensitive", { def: healthDef, on_off: true })).error).not.toBeNull();

    must(await owner.client.rpc("set_custom_field_sensitive", { def: healthDef, on_off: true }));
    expect(must(await admin.from("people").select("custom_fields").eq("id", person).single()).custom_fields).toEqual({ member_no: "A-2" });
    expect(must(await admin.from("person_sensitive_fields").select("vals").eq("person_id", person).single()).vals).toEqual({ allergy: "そば", health: "通院中" });

    must(await owner.client.rpc("set_custom_field_sensitive", { def: healthDef, on_off: false }));
    expect(must(await admin.from("people").select("custom_fields").eq("id", person).single()).custom_fields).toEqual({ member_no: "A-2", health: "通院中" });
    expect(must(await admin.from("person_sensitive_fields").select("vals").eq("person_id", person).single()).vals).toEqual({ allergy: "そば" });
    const logs = must(await admin.from("audit_logs").select("action, detail").eq("organization_id", org).eq("action", "custom_field.sensitive"));
    expect(logs.length).toBe(2);
  });

  it("統合すると要配慮の値も残す側に移る（残す側の値を優先）", async () => {
    const dup = must(await owner.client.rpc("create_person", { org, data: { full_name: "要配慮太郎" } })) as string;
    must(await owner.client.rpc("set_custom_fields", { p_entity: "person", record_id: dup, vals: { allergy: "卵" } }));
    const other = must(await owner.client.rpc("create_person", { org, data: { full_name: "別人" } })) as string;
    must(await owner.client.rpc("set_custom_fields", { p_entity: "person", record_id: other, vals: { allergy: "えび" } }));
    const dup2 = must(await owner.client.rpc("create_person", { org, data: { full_name: "別人2" } })) as string;
    must(await owner.client.rpc("merge_people", { org, keep_id: person, merge_id: dup }));
    expect(must(await admin.from("person_sensitive_fields").select("vals").eq("person_id", person).single()).vals).toEqual({ allergy: "そば" });
    // 残す側に値がなければ、統合される側の値を引き継ぐ
    must(await owner.client.rpc("merge_people", { org, keep_id: dup2, merge_id: other }));
    expect(must(await admin.from("person_sensitive_fields").select("vals").eq("person_id", dup2).single()).vals).toEqual({ allergy: "えび" });
  });

  it("一括出力は、依頼した人に閲覧権限があるときだけ要配慮の列を入れる", async () => {
    const j1 = must(await owner.client.rpc("request_people_export", { org })) as string;
    const j2 = must(await adminNoSens.client.rpc("request_people_export", { org })) as string;
    const jobs = must(await admin.from("jobs").select("id, payload").in("id", [j1, j2]));
    expect(jobs.find((j) => j.id === j1)!.payload.include_sensitive).toBe(true);
    expect(jobs.find((j) => j.id === j2)!.payload.include_sensitive).toBe(false);
    must(await admin.from("jobs").update({ status: "cancelled" }).in("id", [j1, j2]));
  });

  it("本人1人分の出力：管理者だけ。要配慮の項目は閲覧権限があるときだけ入り、出力は操作履歴に残る", async () => {
    expect((await editorSens.client.rpc("export_person_data", { org, person })).error).not.toBeNull();
    const full = must(await owner.client.rpc("export_person_data", { org, person })) as Record<string, unknown>;
    expect((full.person as Record<string, unknown>)["氏名"]).toBe("要配慮 太郎");
    expect(full.custom_fields).toMatchObject({ 会員番号: "A-2", 健康状態: "通院中" });
    expect(full.sensitive_fields).toEqual({ アレルギー: "そば" });
    for (const k of ["contacts", "tags", "notes", "participations", "interactions", "tasks", "form_submissions", "emails", "merged_records"]) expect(full).toHaveProperty(k);
    expect((full.merged_records as unknown[]).length).toBe(1);

    const limited = must(await adminNoSens.client.rpc("export_person_data", { org, person })) as Record<string, unknown>;
    expect(JSON.stringify(limited)).not.toContain("そば");
    const logs = must(await admin.from("audit_logs").select("detail").eq("organization_id", org).eq("action", "person.export_one").eq("target_id", person));
    expect(logs.map((l) => l.detail.include_sensitive).sort()).toEqual([false, true]);
  });

  it("本人1人分の出力：フォームの回答原文は、閲覧権限があっても載せない（フォーム名と受付日時だけ）", async () => {
    const conn = must(await owner.client.from("form_connections").insert({
      organization_id: org, name: "申込", kind: "csv", field_mapping: { 氏名: "full_name", アレルギー欄: "custom:allergy", 会員: "custom:member_no" },
    }).select("id").single()).id;
    const sub = must(await admin.from("form_submissions").insert({
      organization_id: org, connection_id: conn, dedupe_key: randomUUID(), source: "csv", status: "linked", person_id: person,
      raw: { 氏名: "要配慮 太郎", アレルギー欄: "落花生", 会員: "A-9", 感想: "楽しかった" },
    }).select("received_at").single());
    type Sub = { フォーム: string; 受付: string; 回答: unknown };
    const subsOf = (r: Record<string, unknown>) => (r.form_submissions as Sub[]).filter((x) => x.フォーム === "申込");
    const check = async () => {
      for (const who of [owner, adminNoSens]) { // 閲覧権限あり（オーナー）・なし（管理者）
        const doc = must(await who.client.rpc("export_person_data", { org, person })) as Record<string, unknown>;
        const [x] = subsOf(doc);
        expect(new Date(x.受付).getTime()).toBe(new Date(sub.received_at).getTime());
        expect(typeof x.回答).toBe("string"); // 原文の代わりに、個別に渡す旨の説明
        expect(JSON.stringify(doc)).not.toContain("落花生");
        expect(JSON.stringify(doc)).not.toContain("楽しかった");
      }
    };
    await check();
    // 使わなくなった質問の対応づけを外しても、原文は載らない
    must(await owner.client.from("form_connections").update({ field_mapping: { 氏名: "full_name" } }).eq("id", conn));
    await check();
  });
});

describe("人物の保存期間", () => {
  let org2: string;
  let stale: string;
  let recentContact: string;
  let fresh: string;

  beforeAll(async () => {
    org2 = await newOrg(owner, "保存期間の団体");
    stale = must(await owner.client.rpc("create_person", { org: org2, data: { full_name: "古い 人" } })) as string;
    recentContact = must(await owner.client.rpc("create_person", { org: org2, data: { full_name: "最近やりとり 人" } })) as string;
    fresh = must(await owner.client.rpc("create_person", { org: org2, data: { full_name: "新しい 人" } })) as string;
    const old = "now() - interval '800 days'";
    sql(`update public.people set created_at = ${old}, updated_at = ${old}, first_seen_at = ${old} where id in ('${stale}', '${recentContact}');`);
    must(await owner.client.from("interactions").insert({ organization_id: org2, person_id: recentContact, kind: "call", subject: "電話", occurred_at: new Date().toISOString() }));
  });

  it("初期値は設定なし。設定しない組織の人物は消さない", async () => {
    expect(must(await admin.from("organizations").select("people_retention_days").eq("id", org2).single()).people_retention_days).toBeNull();
    must(await admin.rpc("purge_inactive_people", {}));
    expect((await admin.from("people").select("id").eq("id", stale)).data).toHaveLength(1);
  });

  it("確認用の人数は管理者以上が見られる。最後の接点で判定する", async () => {
    expect((await editor.client.rpc("people_retention_preview", { org: org2, days: 730 })).error).not.toBeNull();
    expect(must(await owner.client.rpc("people_retention_preview", { org: org2, days: 730 }))).toBe(1);
    expect(must(await owner.client.rpc("people_retention_preview", { org: org2, days: 1095 }))).toBe(0);
  });

  it("変更はオーナーだけ。範囲外は拒否し、変更は操作履歴に残る", async () => {
    expect((await owner.client.from("organizations").update({ people_retention_days: 730 }).eq("id", org2).select()).data ?? []).toEqual([]);
    expect((await owner.client.rpc("set_people_retention", { org: org2, days: 30 })).error).not.toBeNull();
    must(await owner.client.rpc("set_people_retention", { org: org2, days: 730 }));
    const logs = must(await admin.from("audit_logs").select("detail").eq("organization_id", org2).eq("action", "org.people_retention"));
    expect(logs[0].detail).toMatchObject({ from: null, to: 730 });
  });

  it("期間を過ぎた人物だけを完全に削除し、件数を操作履歴に残す", async () => {
    must(await admin.rpc("purge_inactive_people", {}));
    const left = must(await admin.from("people").select("id").eq("organization_id", org2)).map((p) => p.id).sort();
    expect(left).toEqual([recentContact, fresh].sort());
    const logs = must(await admin.from("audit_logs").select("detail").eq("organization_id", org2).eq("action", "person.retention_purge"));
    expect(logs[0].detail).toMatchObject({ count: 1, days: 730 });
  });

  it("自動削除でも、未紐付けの回答は受付時のメール項目で判断する（項目の用途を入れ替えても別人の回答を消さない）", async () => {
    const o = await newOrg(owner, "保存期間と入れ替えの団体");
    const create = async (name: string, email: string) => must(await owner.client.rpc("create_person", { org: o, data: { full_name: name, emails: [email] } })) as string;
    const a = await create("新姓 A", "auto-a@example.org");
    const b = await create("新姓 B", "auto-b@example.org");
    const conn = must(await owner.client.from("form_connections").insert({
      organization_id: o, name: "申込", kind: "csv", field_mapping: { 氏名: "full_name", メール: "email", 予備: "attr:予備" },
    }).select("id").single()).id as string;
    const receive = async (raw: Record<string, string>) => {
      const id = must(await admin.from("form_submissions").insert({ organization_id: o, connection_id: conn, dedupe_key: randomUUID(), source: "csv", raw }).select("id").single()).id as string;
      expect(must(await admin.rpc("apply_submission", { sub_id: id }))).toBe("needs_review");
      return id;
    };
    const subA = await receive({ 氏名: "旧姓 A", メール: "auto-a@example.org", 予備: "auto-b@example.org" });
    const subB = await receive({ 氏名: "旧姓 B", メール: "auto-b@example.org", 予備: "auto-a@example.org" });
    must(await owner.client.from("form_connections").update({ field_mapping: { 氏名: "full_name", メール: "attr:メール", 予備: "email" } }).eq("id", conn).select("id").single());
    sql(`update public.people set created_at = now() - interval '800 days', updated_at = now() - interval '800 days', first_seen_at = now() - interval '800 days' where id = '${a}';`);
    must(await owner.client.rpc("set_people_retention", { org: o, days: 730 }));
    must(await admin.rpc("purge_inactive_people", {}));
    expect(must(await admin.from("people").select("id").eq("organization_id", o)).map((p) => p.id)).toEqual([b]);
    expect(must(await admin.from("form_submissions").select("id").in("id", [subA, subB])).map((x) => x.id)).toEqual([subB]);
    const logs = must(await admin.from("audit_logs").select("detail").eq("organization_id", o).eq("action", "person.retention_purge"));
    expect(logs[0].detail).toMatchObject({ count: 1, unconfirmed_submissions: 1 });
  });
});

describe("停止中の組織の自動削除", () => {
  let org3: string;
  const jobsOf = async (o: string, kind: string) =>
    must(await admin.from("jobs").select("id, msg_id, status, payload").eq("organization_id", o).eq("kind", kind).order("created_at"));
  const suspend = (o: string, daysAgo: number) =>
    sql(`update public.organizations set status = 'suspended', billing_suspended = true, suspended_at = now() - interval '${daysAgo} days' where id = '${o}';`);

  beforeAll(async () => {
    org3 = await newOrg(owner, "停止中の団体");
    must(await owner.client.rpc("create_person", { org: org3, data: { full_name: "消える 人" } }));
  });

  it("停止に切り替えると停止日時が入り、再開すると消える（予告も消す）", async () => {
    must(await admin.from("organizations").update({ status: "suspended", billing_suspended: true }).eq("id", org3));
    expect(must(await admin.from("organizations").select("suspended_at").eq("id", org3).single()).suspended_at).not.toBeNull();
    sql(`insert into public.org_retention_notices (organization_id, stage, due_at) values ('${org3}', '30d', now());`);
    must(await admin.from("organizations").update({ status: "active", billing_suspended: false }).eq("id", org3));
    expect(must(await admin.from("organizations").select("suspended_at").eq("id", org3).single()).suspended_at).toBeNull();
    expect(must(await admin.from("org_retention_notices").select("stage").eq("organization_id", org3))).toEqual([]);
  });

  const notices = async (o: string) =>
    must(await admin.from("org_retention_notices").select("stage, notified_at, due_at").eq("organization_id", o).order("stage"));
  // ワーカーが予告メールを送った（送信成功）ことにする
  const sendNotice = async (job: { id: string }) => {
    const n = must(await admin.rpc("worker_retention_notice", { job: job.id })) as { due_at: string };
    must(await admin.rpc("worker_mark_notice_sent", { job: job.id, p_due: n.due_at }));
  };
  const queuedNotices = async (o: string) => (await jobsOf(o, "retention_notice")).filter((j) => j.status === "queued");
  const finish = async (jobs: { id: string; msg_id: number }[]) => {
    for (const j of jobs) must(await admin.rpc("worker_complete", { job: j.id, msg: j.msg_id, job_result: {} }));
  };

  it("30日前・7日前に1回ずつ予告し、メンバーが予告を見られる", async () => {
    suspend(org3, 61);
    must(await admin.rpc("process_suspended_orgs"));
    must(await admin.rpc("process_suspended_orgs"));
    expect((await jobsOf(org3, "retention_notice")).map((j) => j.payload.stage)).toEqual(["30d"]);
    expect(must(await editor.client.from("org_retention_notices").select("stage").eq("organization_id", org3))).toEqual([]); // メンバーでない
    expect(must(await owner.client.from("org_retention_notices").select("stage").eq("organization_id", org3))).toEqual([{ stage: "30d" }]);
    await sendNotice((await jobsOf(org3, "retention_notice"))[0]);
    await finish(await queuedNotices(org3));
    // 送信済みの予告は送り直さない
    must(await admin.rpc("process_suspended_orgs"));
    expect(await queuedNotices(org3)).toEqual([]);

    suspend(org3, 84);
    must(await admin.rpc("process_suspended_orgs"));
    expect((await jobsOf(org3, "retention_notice")).map((j) => j.payload.stage)).toEqual(["30d", "7d"]);
    const n = must(await admin.rpc("worker_retention_notice", { job: (await jobsOf(org3, "retention_notice"))[1].id })) as Record<string, unknown>;
    expect(n).toMatchObject({ stage: "7d", still_due: true, org_name: "停止中の団体" });
    expect((n.recipients as { email: string }[]).map((r) => r.email)).toEqual([owner.email]);
    expect((await owner.client.rpc("worker_retention_notice", { job: (await jobsOf(org3, "retention_notice"))[1].id })).error).not.toBeNull();
    expect((await owner.client.rpc("worker_mark_notice_sent", { job: (await jobsOf(org3, "retention_notice"))[1].id, p_due: new Date().toISOString() })).error).not.toBeNull();
  });

  it("最後の予告が遅れても、画面の削除予定日はメールに書いた日付と同じになる", async () => {
    const o = await newOrg(owner, "予告が遅れた団体");
    suspend(o, 61);
    must(await admin.rpc("process_suspended_orgs"));
    await sendNotice((await jobsOf(o, "retention_notice"))[0]);
    await finish(await queuedNotices(o));
    // 画面と同じ読み方（オーナーの権限）
    const screen = async () => orgDeletionDue(must(await owner.client.from("organizations")
      .select("status, billing_suspended, subscription_status, trial_ends_at, current_period_end, cancel_at_period_end, suspended_at, purge_started_at, org_retention_notices(stage, due_at, notified_at)")
      .eq("id", o).single()) as unknown as OrgBilling);
    suspend(o, 86);
    must(await admin.rpc("process_suspended_orgs"));
    expect(await screen()).toEqual({ at: null }); // まだ送っていない
    const job = (await queuedNotices(o))[0];
    const mail = must(await admin.rpc("worker_retention_notice", { job: job.id })) as { due_at: string };
    must(await admin.rpc("worker_mark_notice_sent", { job: job.id, p_due: mail.due_at }));
    expect(Date.parse((await screen())!.at!)).toBe(Date.parse(mail.due_at));
    must(await admin.from("organizations").delete().eq("id", o).select("id"));
  });

  it("予告メールを送れていない（メール未設定・失敗）間は、期限を過ぎても削除せず、翌日に送り直す", async () => {
    // 7日前の予告は登録されたが、ワーカーが送れずに終わった
    await finish(await queuedNotices(org3));
    expect((await notices(org3)).find((x) => x.stage === "7d")!.notified_at).toBeNull();
    suspend(org3, 120);
    sql(`update public.org_retention_notices set created_at = now() - interval '30 days' where organization_id = '${org3}' and stage = '7d';`);
    must(await admin.rpc("process_suspended_orgs"));
    expect(await jobsOf(org3, "org_purge")).toEqual([]);
    // 送り直しのジョブが1件だけ入る
    must(await admin.rpc("process_suspended_orgs"));
    const retry = await queuedNotices(org3);
    expect(retry.map((j) => j.payload.stage)).toEqual(["7d"]);

    // 送れた時点から7日数える。予告に書く日付も送信から7日以上あと
    await sendNotice(retry[0]);
    await finish(retry);
    const sent = (await notices(org3)).find((x) => x.stage === "7d")!;
    expect(new Date(sent.due_at).getTime() - new Date(sent.notified_at!).getTime()).toBeGreaterThanOrEqual(7 * 86400_000 - 1000);
    must(await admin.rpc("process_suspended_orgs"));
    expect(await jobsOf(org3, "org_purge")).toEqual([]);
    sql(`update public.org_retention_notices set notified_at = now() - interval '8 days' where organization_id = '${org3}' and stage = '7d';`);
    must(await admin.rpc("process_suspended_orgs"));
    must(await admin.rpc("process_suspended_orgs"));
    expect(await jobsOf(org3, "org_purge")).toHaveLength(1);
  });

  it("30日前の予告が未送信なら、7日前の予告が済んでいても削除しない", async () => {
    const o = await newOrg(owner, "予告未送信の団体");
    suspend(o, 120);
    must(await admin.rpc("process_suspended_orgs"));
    const js = await jobsOf(o, "retention_notice");
    expect(js.map((j) => j.payload.stage).sort()).toEqual(["30d", "7d"]);
    const n7 = js.find((j) => j.payload.stage === "7d")!;
    await sendNotice(n7);
    await finish(await queuedNotices(o));
    sql(`update public.org_retention_notices set notified_at = now() - interval '8 days' where organization_id = '${o}' and stage = '7d';`);
    must(await admin.rpc("process_suspended_orgs"));
    expect(await jobsOf(o, "org_purge")).toEqual([]);
    await finish(await queuedNotices(o));
    must(await admin.from("organizations").delete().eq("id", o));
  });

  it("削除の直前に再開していたら、削除を始めず消さない", async () => {
    const [job] = await jobsOf(org3, "org_purge");
    must(await admin.from("organizations").update({ status: "active", billing_suspended: false }).eq("id", org3));
    expect(must(await admin.rpc("worker_org_purge_begin", { job: job.id }))).toBe(false);
    expect(must(await admin.from("organizations").select("purge_started_at").eq("id", org3).single()).purge_started_at).toBeNull();
    expect(must(await admin.rpc("worker_purge_org", { job: job.id, msg: job.msg_id, p_files: 0 }))).toBe("skipped");
    expect((await admin.from("organizations").select("id").eq("id", org3)).data).toHaveLength(1);
  });

  it("削除を始めた組織は、契約が再開しても再開しない（ファイルを消し始めた組織を残さない）", async () => {
    const o = await newOrg(owner, "削除中の団体");
    suspend(o, 100);
    sql(`insert into public.org_retention_notices (organization_id, stage, due_at, notified_at) values
         ('${o}', '30d', now(), now() - interval '40 days'), ('${o}', '7d', now(), now() - interval '8 days');`);
    must(await admin.rpc("process_suspended_orgs"));
    const [job] = await jobsOf(o, "org_purge");
    expect(must(await admin.rpc("worker_org_purge_begin", { job: job.id }))).toBe(true);
    expect(must(await admin.rpc("worker_org_purge_begin", { job: job.id }))).toBe(true); // 再試行でも true
    // 支払いが再開しても、契約からの再開処理は削除中の組織を触らない
    must(await admin.from("organizations").update({ subscription_status: "active" }).eq("id", o));
    expect(must(await admin.rpc("refresh_org_access", { org: o }))).toBe("deleting");
    // 直接の再開も拒否する
    expect((await admin.from("organizations").update({ status: "active", billing_suspended: false }).eq("id", o)).error).not.toBeNull();
    expect(must(await admin.from("organizations").select("status").eq("id", o).single()).status).toBe("suspended");
    expect(must(await admin.rpc("worker_purge_org", { job: job.id, msg: job.msg_id, p_files: 0 }))).toBe("deleted");
    expect((await admin.from("organizations").select("id").eq("id", o)).data).toEqual([]);
  });

  it("決済画面を発行した組織は、結果が確定するまで削除を始めない", async () => {
    const o = await newOrg(owner, "決済中の団体");
    suspend(o, 100);
    sql(`insert into public.org_retention_notices (organization_id, stage, due_at, notified_at) values
         ('${o}', '30d', now(), now() - interval '40 days'), ('${o}', '7d', now(), now() - interval '8 days');`);
    // 利用者からは呼べない
    expect((await owner.client.rpc("begin_checkout", { org: o, session_expires: new Date().toISOString() })).error).not.toBeNull();
    const rid = must(await admin.rpc("begin_checkout", { org: o, session_expires: new Date(Date.now() + 3600e3).toISOString() })) as string;
    must(await admin.rpc("attach_checkout_session", { rid, sid: "cs_test_hold" }));
    must(await admin.rpc("process_suspended_orgs"));
    const [job] = await jobsOf(o, "org_purge");
    expect(must(await admin.rpc("worker_org_purge_begin", { job: job.id }))).toBe(false);

    // 決済画面が失効した（通知）→ 保留が解け、削除を始められる
    must(await admin.rpc("close_checkout_session", { sid: "cs_test_hold", p_outcome: "expired" }));
    expect(must(await admin.from("organizations").select("checkout_hold_until").eq("id", o).single()).checkout_hold_until).toBeNull();
    expect(must(await admin.rpc("worker_org_purge_begin", { job: job.id }))).toBe(true);

    // 削除を始めた組織には、新しい決済画面を発行しない
    expect(await admin.rpc("begin_checkout", { org: o, session_expires: new Date(Date.now() + 3600e3).toISOString() }).then((r) => r.data)).toBeNull();
    must(await admin.rpc("worker_purge_org", { job: job.id, msg: job.msg_id, p_files: 0 }));
  });

  it("通知が来ないまま決済画面の期限から3日たてば、保留は切れる。発行に失敗した分は保留しない", async () => {
    const o = await newOrg(owner, "通知なしの団体");
    suspend(o, 100);
    const failed = must(await admin.rpc("begin_checkout", { org: o, session_expires: new Date(Date.now() + 3600e3).toISOString() })) as string;
    must(await admin.rpc("attach_checkout_session", { rid: failed, sid: null }));
    expect(must(await admin.from("organizations").select("checkout_hold_until").eq("id", o).single()).checkout_hold_until).toBeNull();

    must(await admin.rpc("begin_checkout", { org: o, session_expires: new Date(Date.now() + 3600e3).toISOString() }));
    sql(`update public.organizations set checkout_hold_until = now() - interval '1 minute' where id = '${o}';`);
    sql(`insert into public.org_retention_notices (organization_id, stage, due_at, notified_at) values
         ('${o}', '30d', now(), now() - interval '40 days'), ('${o}', '7d', now(), now() - interval '8 days');`);
    must(await admin.rpc("process_suspended_orgs"));
    const [job] = await jobsOf(o, "org_purge");
    expect(must(await admin.rpc("worker_org_purge_begin", { job: job.id }))).toBe(true);
    must(await admin.rpc("worker_purge_org", { job: job.id, msg: job.msg_id, p_files: 0 }));
  });

  it("通知の記録・契約の反映・保留の解除は1つのトランザクション。途中で失敗すれば何も残らず、再送で反映できる", async () => {
    const o = await newOrg(owner, "反映失敗の団体");
    suspend(o, 100);
    const rid = must(await admin.rpc("begin_checkout", { org: o, session_expires: new Date(Date.now() + 3600e3).toISOString() })) as string;
    must(await admin.rpc("attach_checkout_session", { rid, sid: "cs_test_apply" }));
    const eid = `evt_test_${randomUUID()}`;
    const ev = (cycle: string, org = o, event_id = eid) => ({ event_id, event_type: "checkout.session.completed", det: { status: "active" },
      org, customer: "cus_x", subscription: "sub_x", sub_status: "active", cycle,
      period_end: new Date(Date.now() + 30 * 86400e3).toISOString(), cancel_at_end: false, checkout_session: "cs_test_apply" });
    const recorded = async (id: string) => must(await admin.from("billing_events").select("organization_id, detail").eq("id", id));
    expect((await owner.client.rpc("apply_stripe_event", ev("monthly"))).error).not.toBeNull();
    // 反映の途中で失敗（不正な支払い周期）→ イベントの記録も残らず、保留も解けない
    expect((await admin.rpc("apply_stripe_event", ev("weekly"))).error).not.toBeNull();
    expect(await recorded(eid)).toHaveLength(0);
    const held = must(await admin.from("organizations").select("checkout_hold_until, status").eq("id", o).single());
    expect(held.checkout_hold_until).not.toBeNull();
    expect(held.status).toBe("suspended");
    expect(must(await admin.from("org_checkout_sessions").select("closed_at").eq("id", rid).single()).closed_at).toBeNull();
    // 同じイベントの再送は「処理済み」にならず、反映・保留の解除・記録が一緒に入る
    expect(must(await admin.rpc("apply_stripe_event", ev("monthly")))).toBe("active");
    const after = must(await admin.from("organizations").select("checkout_hold_until, status").eq("id", o).single());
    expect(after).toEqual({ checkout_hold_until: null, status: "active" });
    expect(must(await admin.from("org_checkout_sessions").select("outcome").eq("id", rid).single()).outcome).toBe("completed");
    expect(await recorded(eid)).toEqual([{ organization_id: o, detail: { status: "active" } }]);
    // 反映済みのあとの再送は処理しない
    expect(must(await admin.rpc("apply_stripe_event", ev("monthly")))).toBe("duplicate");
    // 削除済みの組織あて：例外にせず、組織なしで記録する（再送は処理済み）
    must(await admin.from("organizations").delete().eq("id", o));
    const eid2 = `evt_test_${randomUUID()}`;
    expect(must(await admin.rpc("apply_stripe_event", ev("monthly", o, eid2)))).toBe("deleted_organization");
    expect(must(await admin.rpc("apply_stripe_event", ev("monthly", o, eid2)))).toBe("duplicate");
    expect(await recorded(eid2)).toEqual([{ organization_id: null,
      detail: { status: "active", deleted_organization_id: o, customer: "cus_x", subscription: "sub_x" } }]);
    must(await admin.from("billing_events").delete().in("id", [eid, eid2]));
  });

  it("削除中（組織の行はまだある）に届いた入金も、組織を削除したあとに返金の確認で探せる", async () => {
    const o = await newOrg(owner, "削除中に入金の団体");
    sql(`update public.organizations set trial_ends_at = now() - interval '200 days' where id = '${o}';`);
    suspend(o, 100);
    sql(`insert into public.org_retention_notices (organization_id, stage, due_at, created_at, notified_at) values
      ('${o}', '30d', now() - interval '1 day', now() - interval '40 days', now() - interval '40 days'),
      ('${o}', '7d', now() - interval '1 day', now() - interval '10 days', now() - interval '10 days');`);
    must(await admin.rpc("process_suspended_orgs"));
    const [job] = await jobsOf(o, "org_purge");
    expect(must(await admin.rpc("worker_org_purge_begin", { job: job.id }))).toBe(true);

    const eid = `evt_test_${randomUUID()}`;
    const ev = { event_id: eid, event_type: "invoice.paid", det: { status: "active" }, org: o, customer: "cus_p", subscription: "sub_p",
      sub_status: "active", cycle: "monthly", period_end: new Date(Date.now() + 30 * 86400e3).toISOString(), cancel_at_end: false, checkout_session: null };
    expect(must(await admin.rpc("apply_stripe_event", ev))).toBe("deleted_organization");
    expect(must(await admin.rpc("apply_stripe_event", ev))).toBe("duplicate");
    // 組織の行は残っていて、契約は反映されず停止・削除中のまま
    const row = must(await admin.from("organizations").select("status, purge_started_at, stripe_subscription_id").eq("id", o).single());
    expect(row).toMatchObject({ status: "suspended", stripe_subscription_id: null });
    expect(row.purge_started_at).not.toBeNull();

    must(await admin.rpc("worker_purge_org", { job: job.id, msg: job.msg_id, p_files: 0 }));
    expect(must(await admin.from("organizations").select("id").eq("id", o))).toHaveLength(0);
    // 運営者の週次の確認と同じく、deleted_organization_id で探す
    expect(must(await admin.from("billing_events").select("id, type, organization_id, detail").eq("detail->>deleted_organization_id", o))).toEqual([
      { id: eid, type: "invoice.paid", organization_id: null, detail: { status: "active", deleted_organization_id: o, customer: "cus_p", subscription: "sub_p" } }]);
    must(await admin.from("billing_events").delete().eq("id", eid));
  });

  it("期限を過ぎた組織を削除し、削除の記録を残す。利用者からは呼べない", async () => {
    suspend(org3, 100);
    must(await admin.rpc("process_suspended_orgs")); // 再開で予告が消えたので、予告からやり直し
    expect(await jobsOf(org3, "org_purge")).toHaveLength(1); // 先ほどの（消さなかった）分だけ
    for (const j of await queuedNotices(org3)) await sendNotice(j);
    await finish(await queuedNotices(org3));
    sql(`update public.org_retention_notices set notified_at = now() - interval '8 days' where organization_id = '${org3}';`);
    must(await admin.rpc("process_suspended_orgs"));
    const job = (await jobsOf(org3, "org_purge")).find((j) => j.status === "queued")!;
    expect((await owner.client.rpc("worker_purge_org", { job: job.id, msg: job.msg_id, p_files: 0 })).error).not.toBeNull();
    expect((await owner.client.rpc("worker_org_purge_begin", { job: job.id })).error).not.toBeNull();
    // 削除を始めていなければ消さない
    expect(must(await admin.rpc("worker_purge_org", { job: job.id, msg: job.msg_id, p_files: 0 }))).toBe("skipped");
    const job2 = (await jobsOf(org3, "org_purge")).length;
    must(await admin.rpc("process_suspended_orgs"));
    const again = (await jobsOf(org3, "org_purge")).find((j) => j.status === "queued")!;
    expect((await jobsOf(org3, "org_purge")).length).toBe(job2 + 1);
    expect(must(await admin.rpc("worker_org_purge_begin", { job: again.id }))).toBe(true);
    expect(must(await admin.rpc("worker_purge_org", { job: again.id, msg: again.msg_id, p_files: 3 }))).toBe("deleted");
    expect((await admin.from("organizations").select("id").eq("id", org3)).data).toEqual([]);
    expect((await admin.from("people").select("id").eq("organization_id", org3)).data).toEqual([]);
    expect(must(await admin.from("org_deletion_log").select("reason, files").eq("organization_id", org3))).toEqual([{ reason: "suspended_90_days", files: 3 }]);
  });
});
