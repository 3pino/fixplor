#!/usr/bin/env bash
# 使い方: scripts/retry-on-429.sh <コマンド> [引数...]
#
# コマンドを実行し、出力に「Too Many Requests（429）」が含まれて失敗したときだけ、待ってからやり直す（最大 TRIES 回。既定 4）。
# Android のビルドは、Gradle が Maven Central などから部品を取るときに 429 で落ちることがある（コードの問題ではない）。
# それ以外の失敗（コンパイルエラー・試験の失敗など）は、やり直さず、そのまま失敗にする。
set -uo pipefail

tries="${TRIES:-4}"
wait_base="${WAIT_BASE:-30}"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT

for ((n = 1; n <= tries; n++)); do
  "$@" 2>&1 | tee "$log"
  code="${PIPESTATUS[0]}"
  if [ "$code" -eq 0 ]; then
    exit 0
  fi
  if ! grep -qE "status code 429|Too Many Requests|HTTP 429" "$log"; then
    exit "$code"
  fi
  if [ "$n" -lt "$tries" ]; then
    wait=$((wait_base * n))
    echo "::warning::429（Too Many Requests）で失敗したので、${wait} 秒待ってやり直します（${n}/${tries} 回目）"
    sleep "$wait"
  fi
done
echo "::error::429 が続いたので、やり直しを諦めます（${tries} 回）"
exit "$code"
