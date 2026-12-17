#!/usr/bin/env bash
# Bounded browser verification for the deck (index.html) and submit.html.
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

timeout 90s node tests/verify-browser.mjs --port "$PORT" 2>&1 | tee scratch/browser-verify.log
STATUS=${PIPESTATUS[0]}
[ "$STATUS" = "124" ] && echo "TIMEOUT: verification exceeded 90s" | tee -a scratch/browser-verify.log
exit "$STATUS"
