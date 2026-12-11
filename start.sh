#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if command -v python3 >/dev/null 2>&1; then
  PY="python3"
elif command -v python >/dev/null 2>&1; then
  PY="python"
else
  echo "Error: Python 3.9+ is required to run OlliteRT-WebUI." >&2
  exit 1
fi

# Allow shorthand: ./start.sh 8085  OR full flags: ./start.sh --port 8085 --upstream http://...
if [ "${1:-}" != "" ] && [[ "${1}" =~ ^[0-9]+$ ]]; then
  PORT_ARG="$1"
  shift
  exec "$PY" "${DIR}/server.py" --port "$PORT_ARG" "$@"
else
  exec "$PY" "${DIR}/server.py" "$@"
fi
