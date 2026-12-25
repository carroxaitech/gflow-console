#!/bin/sh
# Runs inside a one-off container from the gflow image (Xvfb started by
# the image entrypoint on :99). Opens an existing profile's Chrome on Flow
# so the account owner can complete one-time upload-terms consent without
# re-signing in. Also creates a ready-to-pick sample PNG in $HOME (/tmp).
set -e
export DISPLAY="${DISPLAY:-:99}"
i=0
while [ ! -S /tmp/.X11-unix/X99 ] && [ "$i" -lt 50 ]; do
  sleep 0.1
  i=$((i + 1))
done

PROFILE_DIR="${GFLOW_CLI_HOME:-/data/gflow}/profile_${GFLOW_PROFILE:-default}"
if [ -L "$PROFILE_DIR/SingletonLock" ]; then
  lock_target=$(readlink "$PROFILE_DIR/SingletonLock" || true)
  case "$lock_target" in
    "$(hostname)-"*) : ;;
    *) rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonCookie" "$PROFILE_DIR/SingletonSocket" ;;
  esac
fi

# 预置一张合法的 256x256 PNG 示例图到主目录，方便在远程文件选择器里直接点击上传
python3 - <<'PY' || true
import os, struct, zlib

def write_png(path, w=256, h=256):
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        for x in range(w):
            raw.extend((60 + (x * 120 // w), 110 + (y * 100 // h), 220))
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b"")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)

home = os.environ.get("HOME") or "/tmp"
for p in (os.path.join(home, "consent-sample.png"), "/tmp/consent-sample.png"):
    write_png(p)
PY

if command -v autocutsel >/dev/null 2>&1; then
  autocutsel -display "$DISPLAY" >/tmp/autocutsel-clip.log 2>&1 &
  autocutsel -display "$DISPLAY" -selection PRIMARY >/tmp/autocutsel-prim.log 2>&1 &
fi
x11vnc -display "$DISPLAY" -nopw -forever -shared -rfbport 5900 >/tmp/x11vnc.log 2>&1 &
websockify --web=/usr/share/novnc 6080 127.0.0.1:5900 >/tmp/websockify.log 2>&1 &
exec gflow auth open --browser chrome --profile "$GFLOW_PROFILE"
