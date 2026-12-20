import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { disclosureHtml } from "@/lib/disclosure";

// 本人1人分のデータの出力（開示請求への対応）。管理者以上。出力したことは操作履歴に残る（DB側）。
export async function GET(req: Request, { params }: { params: Promise<{ orgId: string; personId: string }> }) {
  const { orgId, personId } = await params;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("export_person_data", { org: orgId, person: personId });
  if (error || !data) {
    const forbidden = error && /permission|権限|forbidden/i.test(error.message);
    return NextResponse.json({ error: forbidden ? "forbidden" : "not_found" }, { status: forbidden ? 403 : 404 });
  }
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (new URL(req.url).searchParams.get("format") === "html") {
    return new NextResponse(disclosureHtml(data as Record<string, unknown>), {
      headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" },
    });
  }
  return new NextResponse(JSON.stringify(data, null, 2), {
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="person-${personId.slice(0, 8)}.json"` },
  });
}
