import "server-only";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";

// 公開フォームの送信確認用の札と、IP アドレスのハッシュ。鍵はサービスロールキーから用途ごとに作る（新しい環境変数を増やさない）
const key = (purpose: string) => createHash("sha256").update(`${purpose}:${env.supabaseServiceRoleKey}`).digest();

const MIN_FILL_MS = 2000; // 表示から送信までの最短時間（機械的な連続送信を止める）

const sign = (body: string) => createHmac("sha256", key("public-form-token")).update(body).digest("base64url");

/** フォームを表示するたびに発行する札（フォームの画面を経由しない送信を止め、二重送信の判定にも使う） */
export function issueFormToken(slug: string, now = Date.now()) {
  const body = `${randomUUID()}.${now}`;
  return `${body}.${sign(`${slug}.${body}`)}`;
}

export function checkFormToken(slug: string, token: string, now = Date.now()): { ok: true; nonce: string } | { ok: false; reason: "invalid" | "too_fast" } {
  const [nonce, issued, sig] = token.split(".");
  if (!nonce || !issued || !sig) return { ok: false, reason: "invalid" };
  const expected = Buffer.from(sign(`${slug}.${nonce}.${issued}`));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "invalid" };
  if (now - Number(issued) < MIN_FILL_MS) return { ok: false, reason: "too_fast" };
  return { ok: true, nonce };
}

/** IP アドレスはそのまま保存しない。鍵付きハッシュにし、日ごとに変える（同じ人を長期間追えないように） */
export function hashIp(ip: string, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  return createHmac("sha256", key("public-form-ip")).update(`${day}:${ip}`).digest("hex").slice(0, 32);
}

/** Vercel が付ける送信元（利用者が書き換えられない）を優先する */
export function clientIp(h: { get(name: string): string | null }) {
  return (h.get("x-vercel-forwarded-for") ?? h.get("x-real-ip") ?? h.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
}
