#!/bin/sh
# Set up the second factor (TOTP authenticator app) for OAuth approvals on the gateway container.
#   scripts/totp-setup.sh          set up: shows a QR code (and the secret) once, then asks for a code to activate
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
$G setup "${1:-$(whoami)}" --qr
echo "인증 앱(1Password, Google Authenticator 등)으로 위 QR을 스캔하세요."
echo "(이전에 추가한 NoHeadless 항목이 있으면 지우세요. 이번 키로 바뀌었습니다.)"
echo
while :; do
  printf "앱에 표시된 6자리 코드: "; read -r CODE
  if $G activate "$CODE" >/dev/null 2>&1; then
    echo "2단계 인증이 켜졌습니다. 이제 OAuth 승인에 관리자 키 + 이 코드가 필요합니다."; break
  fi
  echo "코드가 맞지 않습니다. 기기 시간을 확인하고 지금 표시된 코드로 다시 입력하세요. (중단: Ctrl+C)"
done
