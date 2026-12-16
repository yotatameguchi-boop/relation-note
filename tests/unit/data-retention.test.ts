import { describe, expect, it } from "vitest";
import { evaluateHealth, type OpsHealth } from "@/lib/health";
import { listFilesDeep, removeFolderDeep, type BucketApi } from "@/lib/storage-cleanup";
import { parseArgs } from "../../scripts/lib/operator-log.mjs";

const ORG = "11111111-2222-3333-4444-555555555555";

/** Supabase Storage の list() と同じく、直下だけを返し、サブフォルダは id: null で返す偽物 */
function fakeBucket(paths: string[], opts: { failRemove?: boolean } = {}) {
  const files = new Set(paths);
  const removed: string[][] = [];
  const api: BucketApi = {
    async list(prefix, { limit, offset }) {
      const seen = new Map<string, string | null>();
      for (const p of files) {
        if (!p.startsWith(prefix + "/")) continue;
        const rest = p.slice(prefix.length + 1);
        const [head, ...tail] = rest.split("/");
        seen.set(head, tail.length ? null : `id-${p}`);
      }
      const entries = [...seen].sort().map(([name, id]) => ({ name, id }));
      return { data: entries.slice(offset, offset + limit), error: null };
    },
    async remove(ps) {
      if (opts.failRemove) return { error: { message: "denied" } };
      removed.push(ps);
      for (const p of ps) files.delete(p);
      return { error: null };
    },
  };
  return { api, files, removed };
}

describe("組織フォルダの削除（サブフォルダを含む）", () => {
  it("直下のファイルと analysis/ の中のファイルを両方消す", async () => {
    const b = fakeBucket([`${ORG}/a.jpg`, `${ORG}/analysis/a.jpg`, `${ORG}/analysis/a-t0.jpg`, `${ORG}/x/y/z.jpg`, "other-org/keep.jpg"]);
    expect((await listFilesDeep(b.api, ORG)).sort()).toEqual([`${ORG}/a.jpg`, `${ORG}/analysis/a-t0.jpg`, `${ORG}/analysis/a.jpg`, `${ORG}/x/y/z.jpg`]);
    expect(await removeFolderDeep(b.api, ORG)).toBe(4);
    expect([...b.files]).toEqual(["other-org/keep.jpg"]);
  });

  it("1000件を超えても全部たどり、1000件ずつ消す", async () => {
    const many = Array.from({ length: 2500 }, (_, i) => `${ORG}/analysis/${String(i).padStart(5, "0")}.jpg`);
    const b = fakeBucket([...many, `${ORG}/top.jpg`]);
    expect(await removeFolderDeep(b.api, ORG)).toBe(2501);
    expect(b.removed.map((r) => r.length)).toEqual([1000, 1000, 501]);
    expect(b.files.size).toBe(0);
  });

  it("組織ID以外のフォルダは消さない。削除に失敗したら例外にする（組織の削除を止める）", async () => {
    await expect(removeFolderDeep(fakeBucket(["x/a"]).api, "")).rejects.toThrow();
    await expect(removeFolderDeep(fakeBucket(["x/a"]).api, "x")).rejects.toThrow();
    await expect(removeFolderDeep(fakeBucket([`${ORG}/a.jpg`], { failRemove: true }).api, ORG)).rejects.toThrow("削除できません");
  });
});

describe("監視：バックアップと出力ファイル", () => {
  const ok: OpsHealth = {
    worker_minutes_since_run: 1, queue_length: 0, queue_oldest_minutes: 0, jobs_dead_24h: 0, jobs_running_stuck: 0,
    cron_failures_1h: 0, emails_failed_24h: 0, connectors_in_error: 0, db_size_mb: 10, orgs: { active: 1, suspended: 0, past_due: 0 },
  };
  it("バックアップの記録がまだ無いうちは知らせない", () => {
    expect(evaluateHealth({ ...ok, backup_hours_since: null, backup_encrypted: null }).status).toBe("ok");
  });
  it("48時間を過ぎたら・暗号化していなければ知らせる", () => {
    expect(evaluateHealth({ ...ok, backup_hours_since: 30, backup_encrypted: true }).status).toBe("ok");
    expect(evaluateHealth({ ...ok, backup_hours_since: 49, backup_encrypted: true }).problems).toEqual(["backup_stale:49h"]);
    expect(evaluateHealth({ ...ok, backup_hours_since: 1, backup_encrypted: false }).problems).toEqual(["backup_not_encrypted"]);
  });
  it("24時間を過ぎても消えていない出力ファイルがあれば知らせる", () => {
    expect(evaluateHealth({ ...ok, exports_pending_removal: 2 }).problems).toEqual(["exports_not_removed:2"]);
  });
});

describe("運営者用スクリプトの引数", () => {
  it("--reason / --ticket を取り出し、残りを位置引数にする", () => {
    expect(parseArgs(["a@b.jp", "--reason", "依頼により解除", "--ticket=REQ-1"])).toEqual({
      flags: { reason: "依頼により解除", ticket: "REQ-1" }, rest: ["a@b.jp"],
    });
  });
});
