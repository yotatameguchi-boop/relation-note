import type { Metadata } from "next";
import { Logo } from "@/components/Logo";
import { PublicFormView } from "@/components/PublicFormView";
import { createAdminClient } from "@/lib/supabase/admin";
import { fmtDateTime } from "@/lib/format";
import { issueFormToken } from "@/lib/publicForm-server";
import type { Question } from "@/lib/publicForm";

type Loaded = {
  state: string; title: string | null; org_name: string | null; description?: string; privacy_note?: string;
  success_message?: string; closes_at?: string | null; questions?: Question[];
} | null;

async function load(slug: string): Promise<Loaded> {
  if (!/^[0-9a-f]{24}$/.test(slug)) return null;
  const { data, error } = await createAdminClient().rpc("get_public_form", { p_slug: slug });
  if (error) throw new Error("public form load failed");
  return data as Loaded;
}

// 検索エンジンには載せない（URL を知っている人に向けたページ）
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const f = await load((await params).slug);
  return { title: f?.title ?? "申し込みフォーム", robots: { index: false, follow: false } };
}

const CLOSED: Record<string, string> = {
  closed: "このフォームの受付は終了しました。",
  full: "定員に達したため、受付を終了しました。",
  suspended: "現在、このフォームの受付を停止しています。",
  unpublished: "現在、このフォームは公開されていません。",
};

export default async function PublicFormPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const f = await load(slug);
  const open = f?.state === "open";
  return (
    <div className="pf-wrap">
      <main className="pf-card">
        {f?.org_name && <div className="pf-org">{f.org_name}</div>}
        <h1 className="pf-title">{f?.title ?? "申し込みフォーム"}</h1>
        {!f ? (
          <p>このフォームは見つかりません。URL をご確認ください。</p>
        ) : !open ? (
          <p>{CLOSED[f.state] ?? CLOSED.closed}</p>
        ) : (
          <>
            {f.description && <p className="pf-desc">{f.description}</p>}
            {f.closes_at && <p className="small muted">受付期限：{fmtDateTime(f.closes_at)}</p>}
            <PublicFormView slug={slug} token={issueFormToken(slug)} questions={f.questions ?? []} privacyNote={f.privacy_note ?? ""}
              orgName={f.org_name ?? ""} successMessage={f.success_message ?? ""} />
          </>
        )}
      </main>
      <footer className="pf-foot">
        {open && <p>このフォームは{f.org_name}が作成・管理しています。回答は{f.org_name}に届きます。</p>}
        <span className="pf-brand"><Logo size={16} wordSize={12} /></span>
      </footer>
    </div>
  );
}
