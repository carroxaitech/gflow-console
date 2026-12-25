#!/bin/sh
set -e
if [ -z "$DISPLAY" ]; then
  export DISPLAY=:99
  Xvfb :99 -screen 0 1920x1080x24 >/tmp/xvfb.log 2>&1 &
fi
exec "$@"
