#!/usr/bin/env bash
# 本番（Supabase）のバックアップを取り、暗号化して保存する。個人情報を含むので、リポジトリの外に保存し、他人と共有しない。
#   scripts/backup.sh [保存先の親フォルダ]   （既定：~/Claude/npo-crm-backups）
# 毎日自動で取るには scripts/setup-backup.sh（macOS の launchd に登録する）。
# 保存されるもの：<親フォルダ>/<日時>.tar.gz.enc（暗号化した本体）と .hmac（改ざん・破損の検出用）
#   中身：roles.sql（ロール）／schema.sql（表・関数・RLS）／data.sql（データ。auth.users を含む）
#         storage/（写真・出力ファイル）／manifest.txt（各ファイルの SHA-256 と主要な表の件数）
# 含まれないもの（復元先で設定し直す）：Vault の秘密（暗号鍵がプロジェクトごとに違う）、pg_cron の予定、Edge Function の秘密
# 環境変数
#   BACKUP_COPY_DIR … 暗号化したファイルを、ここにも複製する（iCloud Drive・Google ドライブの同期フォルダ、外付けディスクなど）
#   KEEP_DAYS       … これより古いバックアップを消す（既定 30日。複製先も同じ）
#   KEEP_PLAINTEXT=1… 暗号化前のフォルダを消さずに残す（復元時間の計測など。通常は使わない）
#   SOURCE=local    … 手元のDBから取る（大きなデータで復元時間を測るとき。実行記録は書かない）
# 必要：.env.local の REMOTE_DB_PASSWORD、.env.remote の SUPABASE_SERVICE_ROLE_KEY、supabase CLI、docker、
#       暗号化の合言葉（キーチェーン。scripts/setup-backup.sh で作る）
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib/backup-crypto.sh

PARENT="${1:-$HOME/Claude/npo-crm-backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$PARENT/$STAMP"
ARCHIVE="$PARENT/$STAMP.tar.gz.enc"
umask 077

# 合言葉が無ければ、データに触る前に止める（暗号化しないバックアップを作らない）
BACKUP_KEY="$(backup_passphrase || true)"
if [ -z "$BACKUP_KEY" ]; then
  echo "暗号化の合言葉がありません。先に scripts/setup-backup.sh を実行してください（または BACKUP_PASSPHRASE を設定）。" >&2
  exit 1
fi
if [ -n "${BACKUP_COPY_DIR:-}" ] && [ ! -d "$BACKUP_COPY_DIR" ]; then
  echo "複製先のフォルダがありません：$BACKUP_COPY_DIR" >&2
  exit 1
fi
mkdir -p "$OUT"
# 途中で失敗しても、暗号化していないフォルダを残さない
trap '[ "${KEEP_PLAINTEXT:-0}" = 1 ] || rm -rf "$OUT"' EXIT

if [ "${SOURCE:-remote}" = local ]; then
  # 手元のDB（復元にかかる時間を大きなデータで測るとき）
  POOLER="postgresql://postgres@127.0.0.1:55622/postgres"
  DB_URL="postgresql://postgres:postgres@127.0.0.1:55622/postgres"
  STORAGE_ENV=.env.local
else
  PASS="$(grep '^REMOTE_DB_PASSWORD=' .env.local | cut -d= -f2-)"
  POOLER="$(cat supabase/.temp/pooler-url)"   # postgresql://postgres.<ref>@<host>:5432/postgres（supabase link で作られる）
  DB_URL="${POOLER/@/:$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$PASS")@}"
  STORAGE_ENV=.env.remote
fi

started=$(date +%s)
echo "→ $ARCHIVE"
supabase db dump --db-url "$DB_URL" --role-only -f "$OUT/roles.sql"
supabase db dump --db-url "$DB_URL" -f "$OUT/schema.sql"
supabase db dump --db-url "$DB_URL" --data-only --use-copy -f "$OUT/data.sql"

# schema.sql の復元結果を独立に照合するため、実効権限を COPY 形式で保存する。
psql "$DB_URL" -Xq -v ON_ERROR_STOP=1 -f scripts/lib/public-access.sql \
  -c "COPY (SELECT * FROM pg_temp.public_access) TO STDOUT" > "$OUT/public-access.tsv"
test -s "$OUT/public-access.tsv"

ENV_FILE=$STORAGE_ENV node scripts/storage-sync.mjs download "$OUT/storage"

{
  echo "# RelationNote backup $STAMP"
  echo "# source: $(sed 's/:[^:@]*@/@/' <<<"${POOLER#postgresql://}")"
  echo "## counts"
  psql "$DB_URL" -At -c "select 'organizations', count(*) from organizations union all select 'users', count(*) from users
    union all select 'people', count(*) from people union all select 'event_participations', count(*) from event_participations
    union all select 'interactions', count(*) from interactions union all select 'audit_logs', count(*) from audit_logs
    union all select 'auth.users', count(*) from auth.users union all select 'storage.objects', count(*) from storage.objects order by 1" | tr '|' ' '
  echo "## sha256"
  (cd "$OUT" && find . -type f ! -name manifest.txt -print0 | sort -z | xargs -0 shasum -a 256)
} > "$OUT/manifest.txt"

# 暗号化 → 復号して読めることを確かめる → 平文のフォルダを消す
tar -C "$PARENT" -czf - "$STAMP" | backup_encrypt "$ARCHIVE"
listing="$(backup_decrypt "$ARCHIVE" | tar -tzf -)" || listing=""
grep -qx "$STAMP/manifest.txt" <<<"$listing" || { echo "暗号化したファイルを読み戻せません" >&2; rm -f "$ARCHIVE" "$ARCHIVE.hmac"; exit 1; }
SIZE=$(stat -f %z "$ARCHIVE" 2>/dev/null || stat -c %s "$ARCHIVE")
SHA=$(shasum -a 256 "$ARCHIVE" | cut -d' ' -f1)

COPIES=1
if [ -n "${BACKUP_COPY_DIR:-}" ]; then
  cp "$ARCHIVE" "$ARCHIVE.hmac" "$BACKUP_COPY_DIR/"
  [ "$(shasum -a 256 "$BACKUP_COPY_DIR/$(basename "$ARCHIVE")" | cut -d' ' -f1)" = "$SHA" ] || { echo "複製先のファイルが一致しません" >&2; exit 1; }
  COPIES=2
fi

# 監視（/api/health）が「バックアップが止まっていないか」を見るための実行記録（時刻・大きさ・ハッシュだけ）
if [ "${SOURCE:-remote}" != local ]; then
  # psql の変数は -c では展開されないので標準入力で渡す
  psql "$DB_URL" -q -v ON_ERROR_STOP=1 -v size="$SIZE" -v sha="$SHA" -v copies="$COPIES" -v host="$(hostname -s)" >/dev/null <<'SQL'
select public.record_backup(:size, :'sha', true, :copies, :'host');
SQL
fi

echo "完了（$(( $(date +%s) - started ))秒）：$(du -h "$ARCHIVE" | cut -f1)、複製 ${COPIES}か所"
# 古いバックアップを整理（既定：30日より古いものを削除。以前の暗号化していないフォルダも対象）
find "$PARENT" -mindepth 1 -maxdepth 1 \( -type d -name '20*' -o -name '20*.tar.gz.enc' -o -name '20*.tar.gz.enc.hmac' \) \
  -mtime +"${KEEP_DAYS:-30}" -exec rm -rf {} +
if [ -n "${BACKUP_COPY_DIR:-}" ]; then
  find "$BACKUP_COPY_DIR" -mindepth 1 -maxdepth 1 \( -name '20*.tar.gz.enc' -o -name '20*.tar.gz.enc.hmac' \) -mtime +"${KEEP_DAYS:-30}" -delete
fi
