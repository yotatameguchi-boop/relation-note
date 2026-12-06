// 運営者用：削除済みの組織のフォルダがストレージに残っていないか調べ、残っていれば消す。
// 以前の組織削除はサブフォルダ（photos/<組織ID>/analysis/）を消していなかったので、その残りを片付ける。
//   ENV_FILE=.env.remote node scripts/cleanup-orphan-storage.mjs            … 調べるだけ（件数を表示）
//   ENV_FILE=.env.remote node scripts/cleanup-orphan-storage.mjs --delete --reason "…"  … 消す（運営者のアクセス記録に残る）
import { createClient } from "@supabase/supabase-js";
import { logOperatorAccess, parseArgs } from "./lib/operator-log.mjs";

process.loadEnvFile(process.env.ENV_FILE ?? ".env.local");
const argv = process.argv.slice(2);
const doDelete = argv.includes("--delete");
const { flags } = parseArgs(argv.filter((a) => a !== "--delete"));
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

const { data: orgs, error } = await db.from("organizations").select("id");
if (error) throw error;
const alive = new Set(orgs.map((o) => o.id));

async function listDeep(bucket, dir) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error: e } = await db.storage.from(bucket).list(dir, { limit: 1000, offset });
    if (e) throw e;
    for (const x of data ?? []) {
      const p = dir ? `${dir}/${x.name}` : x.name;
      if (x.id === null) out.push(...(await listDeep(bucket, p)));
      else out.push(p);
    }
    if (!data || data.length < 1000) break;
  }
  return out;
}

let total = 0;
const orphans = [];
for (const bucket of ["photos", "exports"]) {
  const { data: top, error: e } = await db.storage.from(bucket).list("", { limit: 1000 });
  if (e) throw e;
  for (const f of top ?? []) {
    if (f.id !== null || !/^[0-9a-f-]{36}$/.test(f.name) || alive.has(f.name)) continue;
    const files = await listDeep(bucket, f.name);
    orphans.push({ bucket, org: f.name, files });
    total += files.length;
  }
}
for (const o of orphans) console.log(`${o.bucket}/${o.org}：${o.files.length}件（組織は削除済み）`);
console.log(`削除済み組織のファイル：合計 ${total}件`);
if (!doDelete || !total) process.exit(0);

await logOperatorAccess(db, { org: null, action: "other", reason: flags.reason, ticket: flags.ticket,
  detail: { task: "cleanup_orphan_storage", files: total, folders: orphans.length } });
for (const o of orphans) {
  for (let i = 0; i < o.files.length; i += 1000) {
    const { error: e } = await db.storage.from(o.bucket).remove(o.files.slice(i, i + 1000));
    if (e) throw e;
  }
}
console.log(`${total}件を削除しました。`);
