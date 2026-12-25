#!/bin/sh
# Runs inside a one-off container from the gflow image (Xvfb started by
# the image entrypoint on :99). Waits for Xvfb socket, starts X11 clipboard
# sync + noVNC on 6080, then runs interactive Google sign-in.
set -e
export DISPLAY="${DISPLAY:-:99}"
# 等待 Xvfb :99 套接字就绪（最多 5 秒）
i=0
while [ ! -S /tmp/.X11-unix/X99 ] && [ "$i" -lt 50 ]; do
  sleep 0.1
  i=$((i + 1))
done
# Drop a stale Chrome singleton lock left by a crashed earlier run.
PROFILE_DIR="${GFLOW_CLI_HOME:-/data/gflow}/profile_${GFLOW_PROFILE:-default}"
if [ -L "$PROFILE_DIR/SingletonLock" ]; then
  lock_target=$(readlink "$PROFILE_DIR/SingletonLock" || true)
  case "$lock_target" in
    "$(hostname)-"*) : ;;
    *) rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonCookie" "$PROFILE_DIR/SingletonSocket" ;;
  esac
fi
# 后台同步 X11 CLIPBOARD 与 PRIMARY，避免 -fork 阻塞主脚本
if command -v autocutsel >/dev/null 2>&1; then
  autocutsel -display "$DISPLAY" >/tmp/autocutsel-clip.log 2>&1 &
  autocutsel -display "$DISPLAY" -selection PRIMARY >/tmp/autocutsel-prim.log 2>&1 &
fi
x11vnc -display "$DISPLAY" -nopw -forever -shared -rfbport 5900 >/tmp/x11vnc.log 2>&1 &
websockify --web=/usr/share/novnc 6080 127.0.0.1:5900 >/tmp/websockify.log 2>&1 &
if [ -n "$GFLOW_ACCOUNT" ]; then
  exec gflow auth login --browser chrome --profile "$GFLOW_PROFILE" --account "$GFLOW_ACCOUNT"
else
  exec gflow auth login --browser chrome --profile "$GFLOW_PROFILE"
fi
