# バックアップの暗号化・復号（scripts/backup.sh と scripts/restore-test.sh から source する）
#   暗号：AES-256-CBC（openssl enc、鍵は合言葉から PBKDF2 60万回で作る）
#   改ざん・破損の検出：暗号文の HMAC-SHA256 を <ファイル>.hmac に保存し、復号の前に照合する
#   合言葉：macOS のキーチェーン（サービス名 relationnote-backup）。無ければ環境変数 BACKUP_PASSPHRASE
#   合言葉を失うとバックアップは戻せない。scripts/setup-backup.sh の案内どおり、パスワード管理ツールにも保存しておく

BACKUP_KEYCHAIN_SERVICE=relationnote-backup
BACKUP_KDF_ITER=600000

backup_passphrase() {
  if [ -n "${BACKUP_PASSPHRASE:-}" ]; then printf %s "$BACKUP_PASSPHRASE"; return 0; fi
  command -v security >/dev/null 2>&1 || return 1
  security find-generic-password -a "$USER" -s "$BACKUP_KEYCHAIN_SERVICE" -w 2>/dev/null
}

# 合言葉は引数に出さない（ps で見えないよう環境変数 BACKUP_KEY で渡す）
backup_hmac() { # <file>
  BACKUP_KEY="$BACKUP_KEY" python3 -I -c '
import hashlib, hmac, os, sys
h = hmac.new(os.environ["BACKUP_KEY"].encode(), digestmod=hashlib.sha256)
with open(sys.argv[1], "rb") as f:
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
print(h.hexdigest())' "$1"
}

backup_encrypt() { # <stdin: 平文> <out>
  BACKUP_KEY="$BACKUP_KEY" openssl enc -aes-256-cbc -pbkdf2 -iter "$BACKUP_KDF_ITER" -salt -pass env:BACKUP_KEY -out "$1"
  backup_hmac "$1" > "$1.hmac"
}

backup_decrypt() { # <in> → stdout。HMAC が合わなければ失敗する
  [ -f "$1.hmac" ] || { echo "改ざん検出用のファイル（$1.hmac）がありません" >&2; return 1; }
  [ "$(backup_hmac "$1")" = "$(cat "$1.hmac")" ] || { echo "HMAC が一致しません（合言葉が違うか、ファイルが壊れている・書き換えられている）" >&2; return 1; }
  BACKUP_KEY="$BACKUP_KEY" openssl enc -d -aes-256-cbc -pbkdf2 -iter "$BACKUP_KDF_ITER" -pass env:BACKUP_KEY -in "$1"
}
