#!/bin/sh
# 部署后在服务器上运行的冒烟脚本（严禁在开发本机对生产凭证执行）。
set -u

BASE="${CONSOLE_URL:-http://127.0.0.1:8010}"
PWD_FILE="${ADMIN_PASSWORD_FILE:-}"
fail=0

check() {
  desc="$1"; expected="$2"; actual="$3"
  if [ "$actual" = "$expected" ]; then
    echo "OK   $desc ($actual)"
  else
    echo "FAIL $desc expected=$expected actual=$actual"
    fail=1
  fi
}

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/health")
check "健康检查端点可达" "200" "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/")
check "首页 HTML 可达" "200" "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/static/js/main.js")
check "前端入口 ES Module 可达" "200" "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/static/css/tokens.css")
check "前端样式表可达" "200" "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/profiles")
check "未登录访问 profiles 被拒" "401" "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/overview")
check "未登录访问 overview 被拒" "401" "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/v1/models")
check "未带 API Key 访问 /v1/models 被拒" "401" "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$BASE/mcp")
check "未带 Token 访问 /mcp 被拒" "401" "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"password":"__wrong_smoke_pwd__"}' "$BASE/api/auth/login")
check "错误管理员密码被拒" "401" "$code"

if [ -n "$PWD_FILE" ] && [ -r "$PWD_FILE" ]; then
  COOKIE_JAR=$(mktemp)
  trap 'rm -f "$COOKIE_JAR"' EXIT
  ADMIN_PWD=$(tail -n 1 "$PWD_FILE" | tr -d '\r\n')
  PAYLOAD=$(printf '{"password":"%s"}' "$ADMIN_PWD")
  code=$(curl -s -c "$COOKIE_JAR" -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d "$PAYLOAD" "$BASE/api/auth/login")
  check "正确管理员密码登录成功" "200" "$code"

  for ep in /api/auth/me "/api/overview?include_credits=0" /api/connect/info /api/models /api/profiles /api/media /api/service/info /api/sessions/active; do
    code=$(curl -s -b "$COOKIE_JAR" -o /dev/null -w '%{http_code}' "$BASE$ep")
    check "已登录只读接口 $ep" "200" "$code"
  done

  code=$(curl -s -b "$COOKIE_JAR" -o /dev/null -w '%{http_code}' -X DELETE "$BASE/api/media/file?rel=../../etc/passwd")
  check "非法路径删除媒体被拒" "400" "$code"

  code=$(curl -s -b "$COOKIE_JAR" -o /dev/null -w '%{http_code}' -X PATCH -H 'Content-Type: application/json' -d '{"enabled":false}' "$BASE/api/profiles/--bad-flag/toggle")
  check "非法档案名切换开关被拒" "400" "$code"
fi

echo "smoke done (fail=$fail)"
exit "$fail"
