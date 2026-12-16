#!/bin/sh
# Set up the second factor (TOTP authenticator app) for OAuth approvals on the gateway container.
#   scripts/totp-setup.sh          set up (shows the secret / QR once, then asks for a code to activate)
#   scripts/totp-setup.sh status
#   scripts/totp-setup.sh reset    remove it (new OAuth approvals are blocked until it's set up again)
set -e
G="docker exec -i noheadless-gateway node /app/nohead.mjs gateway totp"
case "$1" in
status) $G status; exit ;;
reset)
  printf "Remove the TOTP secret? Existing grants stay valid. [y/N] "; read -r a
  [ "$a" = y ] && $G reset; exit ;;
esac
OUT=$($G setup "${1:-$(whoami)@NoHeadless}") || exit 1
SECRET=$(echo "$OUT" | sed -n 's/.*"secret": "\([A-Z2-7]*\)".*/\1/p')
URI=$(echo "$OUT" | sed -n 's/.*"otpauth_uri": "\(.*\)".*/\1/p')
echo
if command -v qrencode >/dev/null 2>&1; then
  qrencode -t ansiutf8 "$URI"
else
  echo "(brew install qrencode 로 설치하면 QR 코드로 표시됩니다)"
fi
echo "인증 앱(1Password, Google Authenticator 등)에 아래 키를 '설정 키 입력'으로 추가하세요:"
echo
echo "  계정: NoHeadless   키: $SECRET   (시간 기반, 6자리, 30초)"
echo
printf "앱에 표시된 6자리 코드: "; read -r CODE
$G activate "$CODE" && echo "2단계 인증이 켜졌습니다. 이제 OAuth 승인에 관리자 키 + 이 코드가 필요합니다."
