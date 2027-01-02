#!/usr/bin/env bash
# Bounded browser verification for the deck (index.html), submit.html and the v6 broadcast pages.
# Serves the repo locally, drives local Google Chrome over CDP on port 9343
# (no installs), and always kills the server and that Chrome on exit/timeout.
#   bash tests/run-browser-verify.sh        (logs and results go to scratch/)
set -u
cd "$(dirname "$0")/.."
PORT="${PORT:-8765}"
mkdir -p scratch/fixtures scratch/downloads
SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; fi
  pkill -f -- '--remote-debugging-port=9343' 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 1-second test tones (+ invalid fixtures) for the uploader checks.
if command -v ffmpeg >/dev/null 2>&1; then
  ffmpeg -loglevel error -y -f lavfi -i "sine=frequency=440:duration=1" scratch/fixtures/tone.wav
  ffmpeg -loglevel error -y -f lavfi -i "sine=frequency=440:duration=1" -c:a libvorbis scratch/fixtures/tone.ogg
  ffmpeg -loglevel error -y -f lavfi -i "sine=frequency=440:duration=1" -c:a libmp3lame scratch/fixtures/tone.mp3
fi
printf 'not audio\n' > scratch/fixtures/notes.txt
cp -f scratch/fixtures/tone.wav scratch/fixtures/tone.flac 2>/dev/null || true

pkill -f -- '--remote-debugging-port=9343' 2>/dev/null || true
node tests/static-server.mjs "$PORT" &
SERVER_PID=$!
sleep 0.5

LIMIT="${VERIFY_TIMEOUT_S:-150}"
export VERIFY_TIMEOUT_S="$LIMIT"
timeout "${LIMIT}s" node tests/verify-browser.mjs --port "$PORT" 2>&1 | tee scratch/browser-verify.log
STATUS=${PIPESTATUS[0]}
[ "$STATUS" = "124" ] && echo "TIMEOUT: verification exceeded ${LIMIT}s" | tee -a scratch/browser-verify.log

# Broadcast suite: host deck -> viewer stage -> public playlist, against this repo's own Worker code.
# It needs Playwright. A machine without it gets a loud SKIPPED and a non-zero exit, never a silent pass.
if node -e "require('playwright')" >/dev/null 2>&1; then
  PORT="$PORT" timeout "${LIMIT}s" node tests/verify-eclipse.cjs 2>&1 | tee scratch/eclipse.log
  ECLIPSE_STATUS=${PIPESTATUS[0]}
  PORT="$PORT" timeout "${LIMIT}s" node tests/verify-broadcast-v6.cjs 2>&1 | tee scratch/broadcast-v6.log
  V6_STATUS=${PIPESTATUS[0]}
  [ "$V6_STATUS" = "124" ] && echo "TIMEOUT: broadcast check exceeded ${LIMIT}s" | tee -a scratch/broadcast-v6.log
  # The Discord link catcher, loaded as a real extension against a stand-in Discord page.
  PORT="$PORT" timeout "${LIMIT}s" node tests/verify-discord-catcher.cjs 2>&1 | tee scratch/discord-catcher.log
  EXT_STATUS=${PIPESTATUS[0]}
  [ "$EXT_STATUS" = "124" ] && echo "TIMEOUT: catcher check exceeded ${LIMIT}s" | tee -a scratch/discord-catcher.log
  # The standalone Suno Playlist Bridge, loaded as a real extension against a mock suno.com Clerk/studio-api tab.
  PORT="$PORT" timeout "${LIMIT}s" node tests/verify-suno-bridge.cjs 2>&1 | tee scratch/suno-bridge.log
  SUNO_STATUS=${PIPESTATUS[0]}
  [ "$SUNO_STATUS" = "124" ] && echo "TIMEOUT: suno bridge check exceeded ${LIMIT}s" | tee -a scratch/suno-bridge.log
else
  echo "SKIPPED v6 broadcast, Discord catcher and Suno bridge checks: Playwright is not installed, so stage / playlist / inbox / extensions were NOT verified" | tee scratch/broadcast-v6.log
  ECLIPSE_STATUS=3
  V6_STATUS=3
  EXT_STATUS=3
  SUNO_STATUS=3
fi
[ "$STATUS" != "0" ] && exit "$STATUS"
[ "$ECLIPSE_STATUS" != "0" ] && exit "$ECLIPSE_STATUS"
[ "$V6_STATUS" != "0" ] && exit "$V6_STATUS"
[ "$EXT_STATUS" != "0" ] && exit "$EXT_STATUS"
exit "$SUNO_STATUS"
