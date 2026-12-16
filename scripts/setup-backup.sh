#!/usr/bin/env bash
# 運営者のMacで、毎日のバックアップを自動にする（無料。macOS の launchd を使う）。
#   scripts/setup-backup.sh [--copy-dir <複製先フォルダ>] [--hour 3] [--minute 30]
#   scripts/setup-backup.sh --uninstall
# やること
#   1. 暗号化の合言葉を作り、キーチェーンに保存する（既にあればそのまま使う）
#   2. 毎日決まった時刻に scripts/backup.sh を動かす LaunchAgent を登録する
#      その時刻にMacがスリープしていたら、次に起きたときに動く。電源が切れていた日は取れないが、
#      監視（/api/health）が48時間を過ぎたら Issue で知らせる
# 前提：Docker Desktop が起動していること（supabase db dump が使う）。ログは ~/Library/Logs/relationnote-backup.log
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="$(pwd)"
. scripts/lib/backup-crypto.sh

LABEL=app.relationnote.backup
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/relationnote-backup.log"
COPY_DIR=""
HOUR=3
MINUTE=30

while [ $# -gt 0 ]; do
  case "$1" in
    --copy-dir) COPY_DIR="$(cd "$2" && pwd)"; shift 2 ;;
    --hour) HOUR="$2"; shift 2 ;;
    --minute) MINUTE="$2"; shift 2 ;;
    --uninstall)
      launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
      rm -f "$PLIST"
      echo "自動バックアップを止めました（合言葉はキーチェーンに残しています）。"
      exit 0 ;;
    *) echo "usage: $0 [--copy-dir <dir>] [--hour H] [--minute M] | --uninstall" >&2; exit 1 ;;
  esac
done

if security find-generic-password -a "$USER" -s "$BACKUP_KEYCHAIN_SERVICE" >/dev/null 2>&1; then
  echo "合言葉：キーチェーンにあるものを使います。"
else
  security add-generic-password -a "$USER" -s "$BACKUP_KEYCHAIN_SERVICE" -l "RelationNote バックアップの合言葉" \
    -w "$(openssl rand -base64 32)"
  cat <<EOF
合言葉を作り、キーチェーン（項目名「RelationNote バックアップの合言葉」）に保存しました。
【必ず】このMacを失くしても戻せるよう、パスワード管理ツールにも保存してください。表示するには：
  security find-generic-password -a "\$USER" -s $BACKUP_KEYCHAIN_SERVICE -w
EOF
fi

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
ENV_XML=""
[ -n "$COPY_DIR" ] && ENV_XML="<key>EnvironmentVariables</key><dict><key>BACKUP_COPY_DIR</key><string>$COPY_DIR</string></dict>"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/zsh</string><string>-lc</string><string>cd "$REPO" &amp;&amp; scripts/backup.sh</string></array>
  $ENV_XML
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>$HOUR</integer><key>Minute</key><integer>$MINUTE</integer></dict>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
plutil -lint "$PLIST" >/dev/null
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
printf '毎日 %02d:%02d にバックアップします%s。\n' "$HOUR" "$MINUTE" "${COPY_DIR:+（複製先：$COPY_DIR）}"
echo "今すぐ1回試すには：launchctl kickstart gui/$(id -u)/$LABEL （ログ：$LOG）"
