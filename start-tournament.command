#!/bin/bash

cd "$(dirname "$0")" || exit 1

if command -v node >/dev/null 2>&1; then
  PORT="${PORT:-8000}"
  HOST="${HOST:-0.0.0.0}"
  PORT="$PORT" HOST="$HOST" node server/server.js &
  server_pid=$!
  trap 'kill "$server_pid" 2>/dev/null || true' EXIT INT TERM
  sleep 1

  if ! kill -0 "$server_pid" 2>/dev/null; then
    echo "Could not start the Node.js tournament server on port $PORT."
    wait "$server_pid"
    exit 1
  fi

  open "http://127.0.0.1:$PORT"
  echo "Press Control-C to stop the server."
  wait "$server_pid"
  exit 0
fi

echo "Node.js is not installed. Falling back to Python static server (local browser mode)."
if ! command -v python3 >/dev/null 2>&1; then
  echo "Please install Node.js (recommended for 100+ contestants) or Python 3."
  read -r -p "Press Return to close..."
  exit 1
fi

PORT="${PORT:-8000}"
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$PWD" &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true' EXIT INT TERM
sleep 1
open "http://127.0.0.1:$PORT"
echo "Tournament app running at http://127.0.0.1:$PORT"
echo "Press Control-C to stop the server."
wait "$server_pid"
