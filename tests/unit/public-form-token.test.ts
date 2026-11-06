import { describe, expect, it } from "vitest";

process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-key";
const { checkFormToken, clientIp, hashIp, issueFormToken } = await import("@/lib/publicForm-server");

describe("公開フォームの札", () => {
  const SLUG = "a".repeat(24);
  it("表示から2秒未満の送信は止め、それ以降は通す", () => {
    const t = issueFormToken(SLUG, 1_000_000);
    expect(checkFormToken(SLUG, t, 1_001_000)).toEqual({ ok: false, reason: "too_fast" });
    expect(checkFormToken(SLUG, t, 1_002_000)).toMatchObject({ ok: true });
  });
  it("発行時刻の改ざん、別のフォームの札、壊れた札は通さない", () => {
    const t = issueFormToken(SLUG, 1_000_000);
    const [n, , sig] = t.split(".");
    expect(checkFormToken(SLUG, `${n}.1.${sig}`, 2_000_000)).toEqual({ ok: false, reason: "invalid" });
    expect(checkFormToken("b".repeat(24), t, 2_000_000)).toEqual({ ok: false, reason: "invalid" });
    expect(checkFormToken(SLUG, "", 2_000_000)).toEqual({ ok: false, reason: "invalid" });
    expect(checkFormToken(SLUG, "a.b", 2_000_000)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("送信元の扱い", () => {
  it("IP アドレスをそのまま残さず、日が変わると別の値になる", () => {
    const day = Date.UTC(2026, 10, 6);
    const h = hashIp("203.0.113.5", day);
    expect(h).not.toContain("203");
    expect(hashIp("203.0.113.5", day + 3600e3)).toBe(h);
    expect(hashIp("203.0.113.5", day + 86400e3)).not.toBe(h);
    expect(hashIp("203.0.113.6", day)).not.toBe(h);
  });
  it("Vercel が付ける値を優先する", () => {
    const headers = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? null });
    expect(clientIp(headers({ "x-vercel-forwarded-for": "1.1.1.1", "x-forwarded-for": "9.9.9.9" }))).toBe("1.1.1.1");
    expect(clientIp(headers({ "x-forwarded-for": "2.2.2.2, 3.3.3.3" }))).toBe("2.2.2.2");
    expect(clientIp(headers({}))).toBe("unknown");
  });
});
