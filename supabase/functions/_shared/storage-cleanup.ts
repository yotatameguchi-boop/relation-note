// ストレージのフォルダを中のサブフォルダごと消す。
// Supabase Storage の list() はサブフォルダの中身を返さない（フォルダは id が null の項目として返る）ので、たどって消す。
// 組織の削除（画面からの削除と、停止90日後の自動削除）で使う：写真は `<組織ID>/<写真ID>.jpg` に、解析用の縮小画像は `<組織ID>/analysis/...` に置いている。

type Entry = { name: string; id: string | null };
export type BucketApi = {
  list(prefix: string, options: { limit: number; offset: number }): Promise<{ data: Entry[] | null; error: { message: string } | null }>;
  remove(paths: string[]): Promise<{ error: { message: string } | null }>;
};

const PAGE = 1000;

/** prefix 配下のファイルの一覧（サブフォルダを含む） */
export async function listFilesDeep(bucket: BucketApi, prefix: string): Promise<string[]> {
  const files: string[] = [];
  const folders = [prefix.replace(/\/+$/, "")];
  while (folders.length) {
    const dir = folders.pop()!;
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await bucket.list(dir, { limit: PAGE, offset });
      if (error) throw new Error(`ストレージの一覧を取得できません（${dir}）：${error.message}`);
      for (const e of data ?? []) {
        if (e.name === ".emptyFolderPlaceholder") files.push(`${dir}/${e.name}`);
        else if (e.id === null) folders.push(`${dir}/${e.name}`);
        else files.push(`${dir}/${e.name}`);
      }
      if (!data || data.length < PAGE) break;
    }
  }
  return files;
}

/** prefix 配下をすべて消す。消したファイル数を返す。失敗したら例外（組織の削除を止めるため） */
export async function removeFolderDeep(bucket: BucketApi, prefix: string): Promise<number> {
  if (!/^[0-9a-f-]{36}$/.test(prefix.replace(/\/+$/, ""))) throw new Error("組織IDのフォルダ以外は消しません");
  const files = await listFilesDeep(bucket, prefix);
  for (let i = 0; i < files.length; i += PAGE) {
    const { error } = await bucket.remove(files.slice(i, i + PAGE));
    if (error) throw new Error(`ストレージのファイルを削除できません：${error.message}`);
  }
  return files.length;
}
